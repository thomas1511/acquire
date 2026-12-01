import SwiftUI

/// Liquidate as an iPhone app: the web game (the same build as liquidate.titho.nl, carried inside the app so it also
/// starts without a network) in a web view, plus the one thing a browser can't do: phones that find each other
/// without wifi or internet (PeerLink), for a game in airplane mode. See ios/README.md and ARCHITECTUUR.md.
@main
struct LiquidateApp: App {
    var body: some Scene {
        WindowGroup {
            GameView()
                .ignoresSafeArea()
                .background(Color("LaunchBackground").ignoresSafeArea())
        }
    }
}

private struct GameView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> GameViewController { GameViewController() }
    func updateUIViewController(_ controller: GameViewController, context: Context) {}
}
