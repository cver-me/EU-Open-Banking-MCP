import SwiftUI

struct CategoryIcon: View {
    let category: Category
    var size: CGFloat = 32

    var body: some View {
        Image(systemName: category.symbol)
            .font(.system(size: size * 0.45, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(category.color.gradient, in: .circle)
            .accessibilityHidden(true)
    }
}

/// A payee's category icon, or its initials while it has no category.
struct PayeeIcon: View {
    @Environment(AppModel.self) private var model
    let payeeKey: String
    let name: String
    /// Which of the payee's categories to show: spending (out) or income (in).
    let direction: MoneyDirection
    /// The category the transaction came with: covers payees outside the loaded payee list.
    var known: Transaction.PayeeCategory? = nil
    var size: CGFloat = 32

    var body: some View {
        if let category = model.category(of: payeeKey, direction, known: known), category != .uncategorised {
            CategoryIcon(category: category, size: size)
        } else {
            InitialsIcon(name: name, size: size)
        }
    }
}

/// The icon of what a transaction counts as: transfers for a move between the owner's own
/// accounts, its kind's category for a cash withdrawal or a bank fee, else its payee's.
struct TransactionIcon: View {
    let item: HistoryTransaction
    var size: CGFloat = 32

    var body: some View {
        if item.isTransfer {
            CategoryIcon(category: .transfers, size: size)
        } else if let category = item.kindCategory {
            CategoryIcon(category: category, size: size)
        } else {
            let transaction = item.transaction
            PayeeIcon(payeeKey: transaction.payeeKey, name: transaction.payee, direction: item.categoryDirection, known: item.knownCategory, size: size)
        }
    }
}

struct InitialsIcon: View {
    let name: String
    var size: CGFloat = 32

    private var initials: String {
        let letters = name.split(separator: " ").prefix(2).compactMap { $0.first }
        return letters.isEmpty ? "?" : String(letters).uppercased()
    }

    var body: some View {
        Text(initials)
            .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
            .foregroundStyle(.secondary)
            .frame(width: size, height: size)
            .background(.fill.tertiary, in: .circle)
            .accessibilityHidden(true)
    }
}

/// A row of a list, with the icon of what it counts as (TransactionIcon). A move between the
/// owner's own accounts shows a grey amount and where it went or came from; with its arrival,
/// the other side in the same list, it shows the whole move as one row: from one account to
/// the other.
struct TransactionRow: View {
    @Environment(AppModel.self) private var model
    let row: HistoryRow
    var showsDate = false

    private var transaction: Transaction { row.item.transaction }
    private var isTransfer: Bool { row.item.isTransfer }
    private var arrival: Transaction? { row.arrival?.transaction }

    var body: some View {
        let accounts = self.accounts
        HStack(spacing: 12) {
            TransactionIcon(item: row.item)
            VStack(alignment: .leading, spacing: 2) {
                Text(title(accounts))
                    // Two account names can need a second line.
                    .lineLimit(arrival == nil ? 1 : 2)
                HStack(spacing: 4) {
                    if transaction.isPending || arrival?.isPending == true {
                        Text("Pending")
                            .foregroundStyle(.orange)
                        Text("·")
                    }
                    if showsDate, let day = transaction.date {
                        Text(day.short)
                        Text("·")
                    }
                    // Says why money came back from a payee that was paid.
                    if row.item.analysis?.kind == .refund {
                        Text(Kind.refund.name)
                        Text("·")
                    }
                    Text(caption(accounts))
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            amount
        }
        .accessibilityElement(children: .combine)
    }

    /// The two accounts of a whole move; within one bank, without it: the caption names it once.
    private typealias Accounts = (from: String, to: String, bank: String?)

    private var accounts: Accounts? {
        guard let arrival else { return nil }
        let from = model.account(transaction.accountId)
        let to = model.account(arrival.accountId)
        if let from, let to, from.institution == to.institution {
            return (model.title(of: from), model.title(of: to), from.institution)
        }
        return (model.accountName(transaction.accountId), model.accountName(arrival.accountId), nil)
    }

    private func title(_ accounts: Accounts?) -> String {
        if let accounts { return "\(accounts.from) → \(accounts.to)" }
        if isTransfer, let other = transaction.otherSide {
            let name = model.accountName(other.accountId)
            return transaction.direction == .debit ? String(localized: "To \(name)") : String(localized: "From \(name)")
        }
        return transaction.payee
    }

    /// Bank and account ("Starling Bills"): a bank can hold several of them. A whole move names
    /// its two accounts in the title, and here their bank when it is one.
    private func caption(_ accounts: Accounts?) -> String {
        if let accounts { return accounts.bank ?? Kind.internal_transfer.name }
        return model.account(transaction.accountId).map(model.name(of:)) ?? ""
    }

    @ViewBuilder
    private var amount: some View {
        if arrival != nil {
            // What left, and below it what arrived when that differs: another currency, or a fee.
            VStack(alignment: .trailing, spacing: 2) {
                AmountText(amount: transaction.amount, currency: transaction.currency, isOwnMoney: true)
                if let received = transaction.otherSideIfDifferent {
                    Text("→ \(AmountText.format(received.amount, received.currency))")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }
        } else {
            AmountText(amount: transaction.amount, currency: transaction.currency, direction: transaction.direction, isOwnMoney: isTransfer)
        }
    }
}

/// A payment expected soon, with its date as a calendar leaf.
struct UpcomingRow: View {
    let payment: UpcomingPayment

    var body: some View {
        HStack(spacing: 12) {
            VStack(spacing: 0) {
                Text(payment.date.date.formatted(Date.FormatStyle(timeZone: .gmt).month(.abbreviated)).uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.red)
                Text(payment.date.date.formatted(Date.FormatStyle(timeZone: .gmt).day()))
                    .font(.title3.weight(.semibold))
                    .monospacedDigit()
            }
            .frame(width: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(payment.payee).lineLimit(1)
                if payment.late == true {
                    // Still within the Worker's grace: it may yet arrive. Only income late is
                    // worth colour; whether a payment stopped is the Worker's call (overdue).
                    Text("Late — expected earlier").font(.caption)
                        .foregroundStyle(payment.direction == .in ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
                } else {
                    Text(payment.kind.name).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            AmountText(amount: payment.amount, currency: payment.currency, direction: payment.direction.transactionDirection)
        }
        .accessibilityElement(children: .combine)
    }
}

/// An upcoming payment that opens its recurring payment (`item`, from the same response); a
/// plain row when none matches.
struct UpcomingLink: View {
    let payment: UpcomingPayment
    let item: RecurringPayment?

    var body: some View {
        if let item {
            NavigationLink(value: item) { UpcomingRow(payment: payment) }
        } else {
            UpcomingRow(payment: payment)
        }
    }
}

/// Something to act on, as a list row: a bold title, a line of detail and a tinted symbol.
struct AlertLabel<Tint: ShapeStyle>: View {
    let title: String
    let detail: String
    let symbol: String
    let tint: Tint

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: symbol).foregroundStyle(tint)
        }
    }
}

/// Says when the accounts or payee categories didn't load, with a way to try again.
struct ReferenceDataProblem: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let error = model.referenceDataError {
            Section {
                Button {
                    Task { await model.loadReferenceData() }
                } label: {
                    AlertLabel(
                        title: String(localized: "Couldn't load accounts or payee categories"),
                        detail: String(localized: "\(error.localizedDescription) Tap to try again."),
                        symbol: "exclamationmark.triangle.fill",
                        tint: .orange
                    )
                }
                .tint(.primary)
            }
        }
    }
}
