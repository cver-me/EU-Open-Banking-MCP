import SwiftUI

/// An exact amount in its currency. With a direction, money in gets a plus sign and green.
/// Text that isn't a number is shown as it came, never as zero.
struct AmountText: View {
    let amount: String
    let currency: String
    var direction: Direction?
    /// Money that stayed the owner's (a move between their accounts): grey, never green.
    var isOwnMoney = false

    var body: some View {
        let text = Text(Self.format(amount, currency, direction)).monospacedDigit()
        if isOwnMoney {
            text.foregroundStyle(.secondary)
        } else if direction == .credit {
            text.foregroundStyle(.green)
        } else {
            text
        }
    }

    /// "Euro", "British Pound": the currency in words, else its code.
    static func name(of currency: String) -> String {
        Locale.current.localizedString(forCurrencyCode: currency)?.localizedCapitalized ?? currency
    }

    /// "£", "€": the currency's symbol where it has one, else its code.
    static func symbol(of currency: String) -> String {
        let formatter = NumberFormatter()
        formatter.numberStyle = .currency
        formatter.currencyCode = currency
        return formatter.currencySymbol ?? currency
    }

    /// Kept per amount: rows format theirs on every redraw while a list scrolls, and parsing
    /// and formatting a decimal costs far more than looking it up.
    static func format(_ amount: String, _ currency: String, _ direction: Direction? = nil) -> String {
        let key = FormatKey(amount: amount, currency: currency, direction: direction)
        if let kept = formatted[key] { return kept }
        // Thousands of distinct amounts at most; a locale change starts afresh at the next launch.
        if formatted.count > 10_000 { formatted.removeAll(keepingCapacity: true) }
        let text = formatAnew(amount, currency, direction)
        formatted[key] = text
        return text
    }

    private struct FormatKey: Hashable {
        let amount: String
        let currency: String
        let direction: Direction?
    }

    private static var formatted: [FormatKey: String] = [:]

    private static func formatAnew(_ amount: String, _ currency: String, _ direction: Direction?) -> String {
        guard var value = amount.decimal else { return "\(amount) \(currency)" }
        if direction == .debit { value = -abs(value) }
        let style = Decimal.FormatStyle.Currency(code: currency)
        if direction == .credit { return value.formatted(style.sign(strategy: .always())) }
        return value.formatted(style)
    }

    /// For headline figures: no fraction digits once the amount is large.
    static func compact(_ amount: String, _ currency: String) -> String {
        guard let value = amount.decimal else { return "\(amount) \(currency)" }
        if abs(value) >= 10_000 {
            return value.formatted(Decimal.FormatStyle.Currency(code: currency).precision(.fractionLength(0)))
        }
        return value.formatted(Decimal.FormatStyle.Currency(code: currency))
    }
}

/// "+12.5%" style change against a comparison period. For spending, up is bad.
struct ChangeBadge: View {
    let change: Change
    var upIsGood = false

    var body: some View {
        if let badge = change.badge {
            let up = badge.amount > 0
            let size = badge.percent.hasPrefix("-") ? String(badge.percent.dropFirst()) : badge.percent
            Label {
                Text(up ? "+\(size)%" : "-\(size)%")
            } icon: {
                Image(systemName: up ? "arrow.up.right" : "arrow.down.right")
            }
            .labelStyle(.compact)
            .font(.caption.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(up == upIsGood ? Color.green : Color.red)
            // The colour says whether the change is good; VoiceOver hears it in words.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(up ? "Up \(size)%" : "Down \(size)%")
            .accessibilityValue(up == upIsGood ? "Better" : "Worse")
        }
    }
}

/// Icon and title close together, for small inline labels.
struct CompactLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) {
            configuration.icon
            configuration.title
        }
    }
}

extension LabelStyle where Self == CompactLabelStyle {
    static var compact: CompactLabelStyle { CompactLabelStyle() }
}

/// Which accounts a screen shows, by their currency: a pop-up button on the figure it changes,
/// as Home and Spending show it. Each account keeps its own currency and nothing is converted.
/// The change animates, so the figures under it roll and the chart moves instead of jumping.
struct AccountsPicker: View {
    /// The currency shown.
    let currency: String
    /// Every currency there is to pick.
    let currencies: [String]
    /// The chosen currency, kept between launches.
    @Binding var choice: String?

    var body: some View {
        Picker("Accounts", selection: Binding(get: { currency }, set: { value in withAnimation { choice = value } })) {
            // By name, so the menu reads the same on every screen whatever each one shows first.
            ForEach(currencies.sorted { AmountText.name(of: $0) < AmountText.name(of: $1) }, id: \.self) {
                Text("\(AmountText.name(of: $0)) Accounts").tag($0)
            }
        } currentValueLabel: {
            // Short on the button; the menu names each currency in full.
            Text("\(AmountText.symbol(of: currency)) Accounts")
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .fixedSize()
    }
}
