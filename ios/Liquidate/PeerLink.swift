import MultipeerConnectivity
import UIKit
import WebKit

/// The link between phones for a game in airplane mode: Multipeer Connectivity, the technique behind AirDrop. It
/// needs wifi and bluetooth switched on but no network: the phones talk to each other directly.
///
/// This is only the wire (src/net/peer.ts, `appWire`). The page says `start` (with this phone's link id and the
/// player's name), `stop` and `send` (text to one phone); it hears `join`, `leave` and `msg` through
/// `window.lqPeer(event)`, and `trouble` when iOS doesn't let the app search. Every phone that has started connects
/// to every other one nearby; who plays with whom, and what they say, is the page's business (src/game/pair.ts).
///
/// Two phones that both invite each other at the same moment get nowhere, so only the one with the lower link id
/// invites; the other accepts. A phone's Multipeer name is "<link id>|<player name>", so the id comes with every peer.
///
/// Multipeer doesn't always get there by itself: an invitation gets lost, or a session stays "connecting" for good.
/// So while nobody is connected a watch runs (`check`): it invites again the phones it sees, and now and then starts
/// everything afresh.
///
/// The page also asks two things of the phone that have nothing to do with the wire but come the same way: `settings`
/// (open the app's page in Settings) and `awake` (keep the screen from locking).
final class PeerLink: NSObject, WKScriptMessageHandler {
    /// Also in Info.plist (NSBonjourServices), as _liquidate-game._tcp and ._udp.
    private static let service = "liquidate-game"

    weak var webView: WKWebView?

    private var id = ""
    private var name = ""
    /// The page asked for the link (between `start` and `stop`), also while the app is in the background.
    private var wanted = false
    private var me: MCPeerID?
    private var session: MCSession?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?
    /// The phones the page knows as connected, by link id.
    private var connected: [String: MCPeerID] = [:]
    private var retry: DispatchWorkItem?
    /// The phones the search sees now, by link id.
    private var seen: [String: MCPeerID] = [:]
    /// Since when a connection is being made (from the invitation on), if one is.
    private var connecting: Date?
    private var watch: Timer?
    /// Checks since anything happened, and the count at which everything starts afresh.
    private var idle = 0
    private var renewAt = 4
    /// iOS refused the search (no access to the local network).
    private var denied = false

    /// Seconds between two checks while nobody is connected.
    private static let checkEvery: TimeInterval = 5
    /// How long an invitation, and a connection being made, get.
    private static let patience: TimeInterval = 12

    override init() {
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(appWentAway), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(appCameBack), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    // MARK: The page

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let t = body["t"] as? String else { return }
        switch t {
        case "start":
            guard let id = body["id"] as? String, !id.isEmpty, !id.contains("|") else { return }
            self.id = id
            name = body["name"] as? String ?? ""
            wanted = true
            // The page starts without trouble.
            denied = false
            open()
        case "stop":
            wanted = false
            close()
        case "send":
            guard let to = body["to"] as? String, let text = body["text"] as? String, let peer = connected[to] else { return }
            try? session?.send(Data(text.utf8), toPeers: [peer], with: .reliable)
        case "settings":
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        case "awake":
            UIApplication.shared.isIdleTimerDisabled = body["on"] as? Bool ?? false
        default:
            break
        }
    }

    private func tell(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: event), let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.lqPeer && window.lqPeer(\(json))", completionHandler: nil)
    }

    // MARK: Up and down

    /// iOS cuts the connections of an app in the background anyway: let go properly (the other phone knows at once)
    /// and start again when the app is back.
    @objc private func appWentAway() { close() }
    @objc private func appCameBack() {
        guard wanted else { return }
        // The person may come back from Settings: the search says so again if it still isn't allowed.
        allowed(true)
        open()
    }

    /// The page started anew (iOS stopped its process): it knows nothing of what it asked before.
    func reset() {
        wanted = false
        close()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func open() {
        close()
        idle = 0
        fresh()
        let watch = Timer(timeInterval: Self.checkEvery, repeats: true) { [weak self] _ in self?.check() }
        watch.tolerance = 1
        RunLoop.main.add(watch, forMode: .common)
        self.watch = watch
    }

    /// A new session and a new search; what was connected is gone.
    private func fresh() {
        drop()
        let me = Self.peer(named: "\(id)|\(Self.short(name))")
        self.me = me
        let session = MCSession(peer: me, securityIdentity: nil, encryptionPreference: .required)
        session.delegate = self
        self.session = session
        look()
    }

    /// While nobody is connected: invite again whoever is in sight, and every so often start afresh (a session that
    /// failed once sometimes never connects again). The two phones don't do that at the same moment (`renewAt`).
    private func check() {
        guard wanted, let session else { return }
        if !connected.isEmpty {
            idle = 0
            return
        }
        if let connecting, Date().timeIntervalSince(connecting) < Self.patience { return }
        idle += 1
        if idle >= renewAt {
            idle = 0
            renewAt = Int.random(in: 4...6)
            fresh()
            return
        }
        guard let browser else { return look() }
        for (other, peer) in seen where id < other {
            connecting = Date()
            browser.invitePeer(peer, to: session, withContext: nil, timeout: Self.patience)
        }
    }

    /// iOS lets the app search, or not: the page hears it when that changes.
    private func allowed(_ yes: Bool) {
        guard denied == yes else { return }
        denied = !yes
        tell(["t": "trouble", "why": yes ? "" : "denied"])
    }

    /// A search that didn't start. Without access to the local network (the person said no, or switched it off in
    /// Settings) that is error -72008; the page then says where to switch it on. The watch tries again.
    private func failed(_ error: Error) {
        let e = error as NSError
        let code = (e.userInfo["NSNetServicesErrorCode"] as? NSNumber)?.intValue ?? e.code
        if code == -72008 { allowed(false) }
        rest()
    }

    /// Be found and look for others (until a phone is connected).
    private func look() {
        guard let me, wanted, advertiser == nil else { return }
        let advertiser = MCNearbyServiceAdvertiser(peer: me, discoveryInfo: nil, serviceType: Self.service)
        advertiser.delegate = self
        advertiser.startAdvertisingPeer()
        self.advertiser = advertiser
        let browser = MCNearbyServiceBrowser(peer: me, serviceType: Self.service)
        browser.delegate = self
        browser.startBrowsingForPeers()
        self.browser = browser
    }

    /// Stop the radio work of finding phones; the connections stay.
    private func rest() {
        retry?.cancel()
        retry = nil
        seen.removeAll()
        advertiser?.stopAdvertisingPeer()
        advertiser?.delegate = nil
        advertiser = nil
        browser?.stopBrowsingForPeers()
        browser?.delegate = nil
        browser = nil
    }

    private func close() {
        watch?.invalidate()
        watch = nil
        drop()
    }

    /// Let go of the session and the search.
    private func drop() {
        rest()
        connecting = nil
        session?.delegate = nil
        session?.disconnect()
        session = nil
        for id in connected.keys { tell(["t": "leave", "id": id]) }
        connected.removeAll()
    }

    /// Look again in a moment: an invitation that failed, or a phone that left, is found anew by a fresh search.
    private func lookAgain() {
        retry?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.wanted, self.session != nil, self.connected.isEmpty else { return }
            self.rest()
            self.look()
        }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    // MARK: Names

    /// "<link id>|<player name>" → (id, name)
    private static func parts(_ peer: MCPeerID) -> (id: String, name: String)? {
        let pieces = peer.displayName.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false)
        guard pieces.count == 2, !pieces[0].isEmpty else { return nil }
        return (String(pieces[0]), String(pieces[1]))
    }

    /// A Multipeer name holds 63 bytes; the id and the bar take 13.
    private static func short(_ name: String) -> String {
        var name = name
        while name.utf8.count > 48 { name.removeLast() }
        return name
    }

    /// The same MCPeerID for the same name, also after the app restarts: other phones would otherwise see a new
    /// device every time, next to the stale one.
    private static func peer(named name: String) -> MCPeerID {
        let defaults = UserDefaults.standard
        if defaults.string(forKey: "peerName") == name, let data = defaults.data(forKey: "peerID"),
           let kept = try? NSKeyedUnarchiver.unarchivedObject(ofClass: MCPeerID.self, from: data) {
            return kept
        }
        let peer = MCPeerID(displayName: name)
        if let data = try? NSKeyedArchiver.archivedData(withRootObject: peer, requiringSecureCoding: true) {
            defaults.set(data, forKey: "peerID")
            defaults.set(name, forKey: "peerName")
        }
        return peer
    }
}

extension PeerLink: MCNearbyServiceBrowserDelegate, MCNearbyServiceAdvertiserDelegate {
    func browser(_ browser: MCNearbyServiceBrowser, foundPeer peer: MCPeerID, withDiscoveryInfo info: [String: String]?) {
        DispatchQueue.main.async {
            guard browser === self.browser, let session = self.session, let them = Self.parts(peer), them.id != self.id else { return }
            // Something was found, so the search is allowed.
            self.allowed(true)
            self.seen[them.id] = peer
            // The lower id invites.
            if self.id < them.id, self.connected[them.id] == nil {
                self.connecting = Date()
                browser.invitePeer(peer, to: session, withContext: nil, timeout: Self.patience)
            }
        }
    }

    func browser(_ browser: MCNearbyServiceBrowser, lostPeer peer: MCPeerID) {
        DispatchQueue.main.async {
            guard browser === self.browser, let them = Self.parts(peer), self.seen[them.id] == peer else { return }
            self.seen.removeValue(forKey: them.id)
        }
    }

    func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
        DispatchQueue.main.async { if browser === self.browser { self.failed(error) } }
    }

    func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didReceiveInvitationFromPeer peer: MCPeerID, withContext context: Data?, invitationHandler: @escaping (Bool, MCSession?) -> Void) {
        DispatchQueue.main.async {
            guard advertiser === self.advertiser, let session = self.session, let them = Self.parts(peer), them.id != self.id else {
                return invitationHandler(false, nil)
            }
            invitationHandler(true, session)
        }
    }

    func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
        DispatchQueue.main.async { if advertiser === self.advertiser { self.failed(error) } }
    }
}

extension PeerLink: MCSessionDelegate {
    func session(_ session: MCSession, peer: MCPeerID, didChange state: MCSessionState) {
        DispatchQueue.main.async {
            guard session === self.session, let them = Self.parts(peer) else { return }
            switch state {
            case .connecting:
                self.connecting = Date()
            case .connected:
                self.connecting = nil
                self.idle = 0
                self.allowed(true)
                self.connected[them.id] = peer
                self.tell(["t": "join", "id": them.id, "name": them.name])
                // Found: no more searching while this phone is there.
                self.rest()
            case .notConnected:
                self.connecting = nil
                if self.connected.removeValue(forKey: them.id) != nil {
                    self.tell(["t": "leave", "id": them.id])
                }
                if self.connected.isEmpty {
                    self.look()
                    self.lookAgain()
                }
            @unknown default:
                break
            }
        }
    }

    func session(_ session: MCSession, didReceive data: Data, fromPeer peer: MCPeerID) {
        DispatchQueue.main.async {
            guard session === self.session, let them = Self.parts(peer), self.connected[them.id] != nil, let text = String(data: data, encoding: .utf8) else { return }
            self.tell(["t": "msg", "from": them.id, "text": text])
        }
    }

    func session(_ session: MCSession, didReceiveCertificate certificate: [Any]?, fromPeer peer: MCPeerID, certificateHandler: @escaping (Bool) -> Void) {
        certificateHandler(true)
    }

    func session(_ session: MCSession, didReceive stream: InputStream, withName name: String, fromPeer peer: MCPeerID) {}
    func session(_ session: MCSession, didStartReceivingResourceWithName name: String, fromPeer peer: MCPeerID, with progress: Progress) {}
    func session(_ session: MCSession, didFinishReceivingResourceWithName name: String, fromPeer peer: MCPeerID, at url: URL?, withError error: Error?) {}
}
