import Foundation

/// A calendar date as the API writes it (YYYY-MM-DD). Dates are compared as text and shown in
/// UTC, so a day never shifts with the phone's time zone.
nonisolated struct Day: Codable, Hashable, Comparable, Sendable {
    let iso: String

    init(iso: String) { self.iso = iso }

    init(_ date: Date) {
        iso = date.formatted(Day.isoStyle)
    }

    init(from decoder: Decoder) throws {
        iso = try decoder.singleValueContainer().decode(String.self)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(iso)
    }

    static func < (lhs: Day, rhs: Day) -> Bool { lhs.iso < rhs.iso }

    /// Today in UTC, as the Worker counts it.
    static var today: Day { Day(Date()) }

    var date: Date { (try? Date(iso, strategy: Day.isoStyle)) ?? .distantPast }

    func adding(days: Int) -> Day { Day(Day.calendar.date(byAdding: .day, value: days, to: date)!) }
    func adding(months: Int) -> Day { Day(Day.calendar.date(byAdding: .month, value: months, to: date)!) }

    var startOfMonth: Day { Day(Day.calendar.date(from: Day.calendar.dateComponents([.year, .month], from: date))!) }
    var startOfYear: Day { Day(Day.calendar.date(from: Day.calendar.dateComponents([.year], from: date))!) }

    /// Days from this day to another; negative when the other is earlier.
    func days(until other: Day) -> Int {
        Day.calendar.dateComponents([.day], from: date, to: other.date).day ?? 0
    }

    var formatted: String { date.formatted(Day.displayStyle) }
    var short: String { date.formatted(Day.shortStyle) }

    /// "Today", "Yesterday", or the date.
    var relative: String {
        switch days(until: .today) {
        case 0: String(localized: "Today")
        case 1: String(localized: "Yesterday")
        case -1: String(localized: "Tomorrow")
        default: formatted
        }
    }

    private static let isoStyle = Date.ISO8601FormatStyle(timeZone: .gmt).year().month().day()
    private static let displayStyle = Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: .gmt)
    private static let shortStyle = Date.FormatStyle(timeZone: .gmt).day().month(.abbreviated)
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()
}

/// A range of days, both ends included.
nonisolated struct DaySpan: Hashable, Sendable {
    let from: Day
    let to: Day

    /// The last `count` days, today included.
    static func last(days count: Int) -> DaySpan {
        DaySpan(from: Day.today.adding(days: -(count - 1)), to: .today)
    }

    func contains(_ day: Day) -> Bool { from <= day && day <= to }

    /// As the API takes it: dateFrom and dateTo.
    var query: [String: String?] { ["dateFrom": from.iso, "dateTo": to.iso] }
}

nonisolated enum Timestamp {
    /// Parses the API's ISO 8601 instants, with or without fractional seconds.
    static func parse(_ text: String?) -> Date? {
        guard let text else { return nil }
        if let date = try? Date(text, strategy: .iso8601) { return date }
        return try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
}

nonisolated private let posixLocale = Locale(identifier: "en_US_POSIX")

nonisolated extension String {
    /// The API's exact decimal strings as Decimal, read without the phone's locale; nil when
    /// the text isn't a number.
    var decimal: Decimal? { Decimal(string: self, locale: posixLocale) }
}

nonisolated extension Decimal {
    var double: Double { NSDecimalNumber(decimal: self).doubleValue }
}

/// A span of days the app reports on: the Spending tab's choices, and what Home and Siri ask
/// about, so they always count a month the same way.
nonisolated enum Period: String, CaseIterable, Identifiable {
    case thisMonth, lastMonth, last3Months, thisYear, last12Months
    var id: Self { self }

    var name: String {
        switch self {
        case .thisMonth: String(localized: "This Month")
        case .lastMonth: String(localized: "Last Month")
        case .last3Months: String(localized: "Last 3 Months")
        case .thisYear: String(localized: "This Year")
        case .last12Months: String(localized: "Last 12 Months")
        }
    }

    var span: DaySpan {
        let today = Day.today
        switch self {
        case .thisMonth: return DaySpan(from: today.startOfMonth, to: today)
        case .lastMonth: return DaySpan(from: today.startOfMonth.adding(months: -1), to: today.startOfMonth.adding(days: -1))
        case .last3Months: return DaySpan(from: today.adding(months: -3).adding(days: 1), to: today)
        case .thisYear: return DaySpan(from: today.startOfYear, to: today)
        case .last12Months: return DaySpan(from: today.adding(months: -12).adding(days: 1), to: today)
        }
    }
}
