import AppIntents
import SwiftUI

/// One currency's amount in an answer, with its change from the period before when there is
/// one. Each currency appears once in an answer, as answers are built per currency.
nonisolated struct AnswerAmount: Hashable, Sendable {
    let currency: String
    let amount: String
    var change: Change? = nil
    /// `.credit` for money that came in: shown with a plus, in green.
    var direction: Direction? = nil

    /// As Shortcuts and Siri take it: a number they can compare, add or read out.
    var value: IntentCurrencyAmount { IntentCurrencyAmount(amount: amount.decimal ?? 0, currencyCode: currency) }
}

/// What Siri, Spotlight and Shortcuts show for an answer, as the HIG asks of a snippet: it says
/// what was asked and the answer by itself, so no dialogue line repeats it above. A header (the
/// icon and what was asked), then the amounts large. The spoken answer says it all in full, for
/// when nothing can be seen.
struct AnswerSnippet: View {
    let symbol: String
    let tint: Color
    let title: String
    /// The period asked about, beside the title.
    var subtitle: String? = nil
    let amounts: [AnswerAmount]
    /// Follows a change badge, as in "vs. previous period".
    var comparison: String? = nil
    var note: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SnippetHeader(symbol: symbol, tint: tint, title: title, subtitle: subtitle)
            VStack(alignment: .leading, spacing: 6) {
                if amounts.isEmpty {
                    Text("Nothing").font(Self.amountFont(lead: true))
                }
                ForEach(amounts, id: \.currency) { amount in
                    VStack(alignment: .leading, spacing: 2) {
                        // Whole units once large, as on Home; Siri says it exactly.
                        Text(AmountText.compact(amount.amount, amount.currency))
                            .font(Self.amountFont(lead: amount.currency == amounts.first?.currency))
                            .monospacedDigit()
                            .lineLimit(1)
                            .minimumScaleFactor(0.6)
                        if let change = amount.change, change.badge != nil, let comparison {
                            HStack(spacing: 4) {
                                ChangeBadge(change: change)
                                Text(comparison).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            if let note {
                Label(note, systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        // A snippet is at most 400 points tall.
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    /// The first currency leads, as on Home; others follow smaller.
    private static func amountFont(lead: Bool) -> Font {
        .system(lead ? .largeTitle : .title2, design: .rounded, weight: .bold)
    }
}

/// A payee's answer: this month beside last month, the last payment, and a way into its payments
/// (the HIG's deep link for more than a snippet should hold).
struct PayeeSnippet: View {
    let payee: PayeeEntity
    let answer: PayeeAnswer

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SnippetHeader(symbol: payee.category.symbol, tint: payee.category.color, title: payee.name)
            // Side by side, or one above the other when large text doesn't fit.
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 16) { figures }
                VStack(alignment: .leading, spacing: 8) { figures }
            }
            lastPayment
                .font(.footnote)
                .foregroundStyle(.secondary)
                .monospacedDigit()
            Button(intent: OpenPayeeIntent(target: payee)) {
                Label("Show Payments", systemImage: "list.bullet")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        // A snippet is at most 400 points tall.
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    @ViewBuilder private var figures: some View {
        PayeeFigure(title: "This month", month: answer.thisMonth)
        PayeeFigure(title: "Last month", month: answer.lastMonth)
    }

    /// Money that came in shows with a plus, in green, as in the payee's transactions.
    private var lastPayment: Text {
        let last = answer.last
        let incoming = last.direction == .credit
        let amount = Text(AmountText.format(last.amount, last.currency, incoming ? .credit : nil))
            .foregroundStyle(incoming ? .green : .secondary)
        return Text("Last payment \(amount) · \(last.date?.relative ?? "")")
    }
}

/// One month of a payee: what was paid (or came in, for a payee that only pays you), and what
/// came in besides, as the payee's screen shows it.
private struct PayeeFigure: View {
    let title: LocalizedStringKey
    let month: PayeeMonth

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(Self.listed(month.amounts))
                .font(.system(.title2, design: .rounded, weight: .bold))
                .foregroundStyle(month.amounts.first?.direction == .credit ? .green : .primary)
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.6)
            if !month.received.isEmpty {
                Text("\(Self.listed(month.received)) received")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private static func listed(_ amounts: [AnswerAmount]) -> String {
        amounts.isEmpty
            ? String(localized: "Nothing")
            : amounts.map { AmountText.format($0.amount, $0.currency, $0.direction) }.formatted(.list(type: .and))
    }
}

/// The icon and what the snippet is about.
private struct SnippetHeader: View {
    let symbol: String
    let tint: Color
    let title: String
    var subtitle: String? = nil

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 26, height: 26)
                .background(tint.gradient, in: .circle)
                .accessibilityHidden(true)
            Text(title).font(.headline).lineLimit(2)
            Spacer(minLength: 8)
            if let subtitle {
                Text(subtitle).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Shows a payee's answer card. A snippet intent, so its button can open the payee: the card
/// is drawn again from the history the answer just loaded, and never past the app's lock.
struct PayeeSnippetIntent: SnippetIntent {
    static let title: LocalizedStringResource = "Payee Spending Card"
    static let isDiscoverable = false

    @Parameter(title: "Payee")
    var payee: PayeeEntity

    @Dependency private var model: AppModel

    init() {}
    init(payee: PayeeEntity) { self.payee = payee }

    @MainActor
    func perform() async throws -> some IntentResult & ShowsSnippetView {
        // The same copy the spoken answer read, so the two agree.
        guard !AppLock.shared.showsLockScreen, let answer = try await PayeeAnswer.load(payee, model, refresh: false),
              !AppLock.shared.showsLockScreen else {
            return .result(view: Optional<PayeeSnippet>.none)
        }
        return .result(view: PayeeSnippet(payee: payee, answer: answer))
    }
}
