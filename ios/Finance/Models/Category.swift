import SwiftUI

/// A payee's category: a spending one for money paid to it, an income one for money it sends
/// (people and transfers are both). Fees and cash follow from a transaction's kind, and
/// `uncategorised` means none was chosen (or the value is one this app doesn't know).
nonisolated enum Category: String, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case groceries, eating_out, transport, travel, shopping, home, bills, subscriptions, health
    case leisure, personal_care, taxes_government, gifts_donations, people, transfers, other
    case work, family, interest, sales, government, money_back, other_income
    case fees, cash, uncategorised

    var id: String { rawValue }

    /// The spending categories the owner (or the model) can give a payee.
    private static let spending: [Category] = [
        .groceries, .eating_out, .transport, .travel, .shopping, .home, .bills, .subscriptions, .health,
        .leisure, .personal_care, .taxes_government, .gifts_donations, .people, .transfers, .other,
    ]

    /// The income categories the owner (or the model) can give a payee, for the money it sends.
    private static let income: [Category] = [
        .work, .family, .people, .interest, .sales, .government, .money_back, .transfers, .other_income,
    ]

    /// The categories a payee can have for money in that direction.
    static func assignable(_ direction: MoneyDirection) -> [Category] {
        direction == .in ? income : spending
    }

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Category(rawValue: raw) ?? .uncategorised
    }

    var name: String {
        switch self {
        case .groceries: String(localized: "Groceries")
        case .eating_out: String(localized: "Eating out")
        case .transport: String(localized: "Transport")
        case .travel: String(localized: "Travel")
        case .shopping: String(localized: "Shopping")
        case .home: String(localized: "Home")
        case .bills: String(localized: "Bills")
        case .subscriptions: String(localized: "Subscriptions")
        case .health: String(localized: "Health")
        case .leisure: String(localized: "Leisure")
        case .personal_care: String(localized: "Personal care")
        case .taxes_government: String(localized: "Taxes & government")
        case .gifts_donations: String(localized: "Gifts & donations")
        case .people: String(localized: "People")
        case .transfers: String(localized: "Transfers")
        case .other: String(localized: "Other")
        case .work: String(localized: "Work")
        case .family: String(localized: "Family")
        case .interest: String(localized: "Interest")
        case .sales: String(localized: "Sales")
        case .government: String(localized: "Government")
        case .money_back: String(localized: "Money back")
        case .other_income: String(localized: "Other income")
        case .fees: String(localized: "Fees")
        case .cash: String(localized: "Cash")
        case .uncategorised: String(localized: "Uncategorised")
        }
    }

    var symbol: String {
        switch self {
        case .groceries: "cart.fill"
        case .eating_out: "fork.knife"
        case .transport: "tram.fill"
        case .travel: "airplane"
        case .shopping: "bag.fill"
        case .home: "house.fill"
        case .bills: "bolt.fill"
        case .subscriptions: "repeat"
        case .health: "cross.case.fill"
        case .leisure: "theatermasks.fill"
        case .personal_care: "scissors"
        case .taxes_government: "building.columns.fill"
        case .gifts_donations: "gift.fill"
        case .people: "person.2.fill"
        case .transfers: "arrow.left.arrow.right"
        case .other: "ellipsis"
        case .work: "briefcase.fill"
        case .family: "figure.2.and.child.holdinghands"
        case .interest: "chart.line.uptrend.xyaxis"
        case .sales: "tag.fill"
        case .government: "building.columns.fill"
        case .money_back: "arrow.uturn.backward"
        case .other_income: "ellipsis"
        case .fees: "percent"
        case .cash: "banknote.fill"
        case .uncategorised: "questionmark"
        }
    }

    var color: Color {
        switch self {
        case .groceries: .green
        case .eating_out: .orange
        case .transport: .blue
        case .travel: .cyan
        case .shopping: .pink
        case .home: .brown
        case .bills: .yellow
        case .subscriptions: .purple
        case .health: .red
        case .leisure: .indigo
        case .personal_care: .mint
        case .taxes_government: Color(.systemGray)
        case .gifts_donations: .teal
        case .people: Color(red: 0.95, green: 0.55, blue: 0.45)
        case .transfers: Color(.systemGray2)
        case .other: Color(.systemGray3)
        case .work: .green
        case .family: .orange
        case .interest: .teal
        case .sales: .pink
        case .government: .indigo
        case .money_back: .mint
        case .other_income: Color(.systemGray3)
        case .fees: .red
        case .cash: Color(red: 0.4, green: 0.65, blue: 0.4)
        case .uncategorised: Color(.systemGray4)
        }
    }
}

/// What a transaction is, as the Worker's analysis decided.
nonisolated enum Kind: String, Codable, Hashable, Sendable {
    case spending, income, internal_transfer, refund, fee, cash_withdrawal, unknown

    /// The Worker gives these their kind's category (cash, fees), whatever the payee's.
    var decidesCategory: Bool { categoryNote != nil }

    /// Why the payee's category doesn't apply, for a kind that decides its own.
    var categoryNote: LocalizedStringResource? {
        switch self {
        case .cash_withdrawal: "A cash withdrawal, by the bank's wording: it counts as cash, whatever the payee's category."
        case .fee: "A bank fee, by the bank's wording: it counts as fees, whatever the payee's category."
        case .spending, .income, .internal_transfer, .refund, .unknown: nil
        }
    }

    init(from decoder: Decoder) throws {
        self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }

    var name: String {
        switch self {
        case .spending: String(localized: "Spending")
        case .income: String(localized: "Income")
        case .internal_transfer: String(localized: "Between your accounts")
        // Every kind of money back for what was paid: a refund, compensation, cashback.
        case .refund: String(localized: "Money back")
        case .fee: String(localized: "Fee")
        case .cash_withdrawal: String(localized: "Cash withdrawal")
        case .unknown: String(localized: "Other")
        }
    }
}
