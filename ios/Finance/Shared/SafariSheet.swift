import SafariServices
import SwiftUI

/// Opens bank and setup links in Safari inside the app.
struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.barCollapsingEnabled = true
        let controller = SFSafariViewController(url: url, configuration: configuration)
        controller.dismissButtonStyle = .done
        return controller
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

extension View {
    /// Opens `link` in Safari inside the app while it is set; `onDismiss` runs when it closes.
    /// Callers pass `model.dataChanged`, since the page may have changed data on the Worker.
    func safariSheet(_ link: Binding<URL?>, onDismiss: @escaping () -> Void = {}) -> some View {
        let item = Binding(
            get: { link.wrappedValue.map(IdentifiableURL.init) },
            set: { link.wrappedValue = $0?.url }
        )
        return fullScreenCover(item: item, onDismiss: onDismiss) { SafariView(url: $0.url).ignoresSafeArea() }
    }
}

private struct IdentifiableURL: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}
