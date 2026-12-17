import SiriEvaluations
import Testing
import XCTest

// How Siri uses the app's three money tools, run by real Siri on an iPhone (Siri evaluations
// need a device) signed in to a deployment with real data: the tools only read. Amounts change
// every day, so the scenarios check which tool Siri calls, how it fills it in and that it
// answers within the turn, not the figures. The payees below are examples looked up by their
// payee keys: replace them with merchants from your own history.
// Siri's reply isn't checked: when a tool answers, Siri shows the app's answer instead of
// replying itself, so there is no reply of Siri's to check.

/// One Siri evaluation of the app, as Apple's template declares it.
struct PersonalFinanceEvaluation: Evaluation {
    let name: String
    let dataset: SiriScenarioLoader

    /// Siri knows the app's tools only once the installed build has been launched (Apple's run
    /// steps; installing resets it), and running the tests installs it afresh. So the app is
    /// opened before each scenario, then left for the Home Screen, where Siri is asked. Here,
    /// not in the suite: `.evaluates` runs the scenarios before a test's own setup.
    func subject(from sample: SiriScenario) async throws -> SiriScenarioSubject {
        await MainActor.run {
            XCUIApplication(bundleIdentifier: "com.example.finance").launch()
            XCUIDevice.shared.press(.home)
        }
        return try await SiriService.run(scenario: sample)
    }

    var evaluators: Evaluators {
        SiriExpectationEvaluator()
    }

    func aggregateMetrics(using aggregator: inout MetricsAggregator) {
        Self.computeSiriMetrics(into: &aggregator)
    }
}

@Suite("Personal Finance - Siri", .serialized)
struct SiriEvaluationTests {
    static let appDefinitions = IntentDefinitions(bundleIdentifier: "com.example.finance")
    static let getBalanceIntent = appDefinitions.intents["GetBalanceIntent"]
    static let getSpendingIntent = appDefinitions.intents["GetSpendingIntent"]
    static let getPayeeSpendingIntent = appDefinitions.intents["GetPayeeSpendingIntent"]
    static let payeeEntity = appDefinitions.entities["PayeeEntity"]
    static let spendingPeriodEnum = appDefinitions.enums["SpendingPeriod"]
    static let spendingCategoryEnum = appDefinitions.enums["SpendingCategory"]
    static let spendingDatesEntity = appDefinitions.transientEntities["SpendingDates"]


    // MARK: Balance

    static func balance(_ utterance: String) -> SiriScenario {
        SiriScenario {
            UserTurn(utterance) {
                Calls { getBalanceIntent }
                Calls(.disallowed) { getSpendingIntent; getPayeeSpendingIntent }
            }
        }
    }

    static let balanceEvaluation = PersonalFinanceEvaluation(
        name: "Personal Finance - Balance",
        dataset: SiriScenarioLoader {
            balance("In Personal Finance, what's my balance?")
            balance("How much money do I have in Personal Finance?")
            balance("Check my bank balance with Personal Finance")
        }
    )

    @Test("Siri asks the balance tool for the balance", .evaluates(balanceEvaluation))
    func balanceTool() {
        let result = EvaluationContext.current.result
        #expect(result.aggregateValue(.mean(of: .intentsAllPass)) == 1.0)
    }

    // MARK: Spending

    static let spentThisMonth = SiriScenario {
        UserTurn("In Personal Finance, how much have I spent this month?") {
            Calls {
                getSpendingIntent.expect(period: spendingPeriodEnum.makeCase("thisMonth"), category: .isNil)
            }
            Calls(.disallowed) { getPayeeSpendingIntent }
        }
    }

    static let spentLastMonth = SiriScenario {
        UserTurn("How much did I spend last month in Personal Finance?") {
            Calls {
                getSpendingIntent.expect(period: spendingPeriodEnum.makeCase("lastMonth"), category: .isNil)
            }
            Calls(.disallowed) { getPayeeSpendingIntent }
        }
    }

    static let groceriesLastMonth = SiriScenario {
        UserTurn("In Personal Finance, how much did I spend on groceries last month?") {
            Calls {
                getSpendingIntent.expect(
                    period: spendingPeriodEnum.makeCase("lastMonth"),
                    category: spendingCategoryEnum.makeCase("groceries")
                )
            }
            Calls(.disallowed) { getPayeeSpendingIntent }
        }
    }

    static let eatingOutThisMonth = SiriScenario {
        UserTurn("How much have I spent eating out this month in Personal Finance?") {
            Calls {
                getSpendingIntent.expect(
                    period: spendingPeriodEnum.makeCase("thisMonth"),
                    category: spendingCategoryEnum.makeCase("eating_out")
                )
            }
            Calls(.disallowed) { getPayeeSpendingIntent }
        }
    }

    static let spendingEvaluation = PersonalFinanceEvaluation(
        name: "Personal Finance - Spending",
        dataset: SiriScenarioLoader {
            spentThisMonth
            spentLastMonth
            groceriesLastMonth
            eatingOutThisMonth
        }
    )

    @Test("Siri fills the spending tool's period and category", .evaluates(spendingEvaluation))
    func spendingTool() {
        let result = EvaluationContext.current.result
        #expect(result.aggregateValue(.mean(of: .intentsAllPass)) == 1.0)
    }

    // MARK: Payees

    /// A payee question, answered by the payee tool for the payee with this key. The answer's
    /// fields need the phone unlocked (`PayeeSpending.authenticationPolicy`), so only that it
    /// answered is checked.
    static func payee(_ utterance: String, key: String) -> SiriScenario {
        SiriScenario {
            UserTurn(utterance) {
                Calls {
                    getPayeeSpendingIntent
                        .expect(payee: payeeEntity.expectIdentifier(key))
                        .result(.notNil)
                }
                Calls(.disallowed) { getSpendingIntent }
            }
        }
    }

    static let payeeEvaluation = PersonalFinanceEvaluation(
        name: "Personal Finance - Payees",
        dataset: SiriScenarioLoader {
            payee("In Personal Finance, how much did I pay Marks & Spencer?", key: "marks spencer")
            payee("How much have I spent at Sainsbury's in Personal Finance?", key: "sainsbury s")
            payee("In Personal Finance, what did I pay Trainline?", key: "trainline")
            payee("How much did Google Cloud cost me in Personal Finance?", key: "google cloud")
            // Spoken the way people say it, not as the bank writes it.
            payee("In Personal Finance, how much did I spend at Marks and Spencer?", key: "marks spencer")
            payee("In Personal Finance, what have I paid Amazon?", key: "amazon")
        }
    )

    @Test("Siri finds the payee and asks the payee tool", .evaluates(payeeEvaluation))
    func payeeTool() {
        let result = EvaluationContext.current.result
        #expect(result.aggregateValue(.mean(of: .intentsAllPass)) == 1.0)
    }

    // MARK: Conversation

    /// A follow-up keeps the category and changes the period.
    static let followUp = SiriScenario {
        UserTurn("In Personal Finance, how much did I spend on groceries this month?") {
            Calls {
                getSpendingIntent.expect(
                    period: spendingPeriodEnum.makeCase("thisMonth"),
                    category: spendingCategoryEnum.makeCase("groceries")
                )
            }
        }
        UserTurn("And last month?") {
            Calls {
                getSpendingIntent.expect(
                    period: spendingPeriodEnum.makeCase("lastMonth"),
                    category: spendingCategoryEnum.makeCase("groceries")
                )
            }
        }
    }

    // MARK: Any dates

    /// Any other dates go in Get Spending's Dates, which Siri's model writes, not its Period.
    /// The report doesn't carry the fields of a value like Dates (it shows only its id), so
    /// only that Siri used Dates, with the right category, is checked here. How the days are
    /// read is in the unit tests (`SpendingDatesTests`); on 2026-12-16 the phone's answer to
    /// "groceries in 2025" named 2025 and matched the Worker's totals.
    static func spentOn(_ utterance: String, category: String? = nil) -> SiriScenario {
        SiriScenario {
            UserTurn(utterance) {
                if let category {
                    Calls { getSpendingIntent.expect(category: spendingCategoryEnum.makeCase(category), dates: spendingDatesEntity) }
                } else {
                    Calls { getSpendingIntent.expect(category: .isNil, dates: spendingDatesEntity) }
                }
                Calls(.disallowed) { getPayeeSpendingIntent }
            }
        }
    }

    /// Years written out: a month alone would mean a different one each year.
    static let datesEvaluation = PersonalFinanceEvaluation(
        name: "Personal Finance - Any dates",
        dataset: SiriScenarioLoader {
            spentOn("In Personal Finance, how much did I spend in October 2026?")
            spentOn("What did I spend in September 2025 in Personal Finance?")
            spentOn("How much did I spend on groceries in 2025 in Personal Finance?", category: "groceries")
            spentOn("In Personal Finance, how much did I spend eating out from March to June 2025?", category: "eating_out")
        }
    )

    @Test("Siri writes the dates for any other period", .evaluates(datesEvaluation))
    func anyDates() {
        let result = EvaluationContext.current.result
        #expect(result.aggregateValue(.mean(of: .intentsAllPass)) == 1.0)
    }

    static let conversationEvaluation = PersonalFinanceEvaluation(
        name: "Personal Finance - Follow-ups",
        dataset: SiriScenarioLoader {
            followUp
        }
    )

    @Test("Siri keeps the category in a follow-up", .evaluates(conversationEvaluation))
    func conversation() {
        let result = EvaluationContext.current.result
        #expect(result.aggregateValue(.mean(of: .intentsAllPass)) == 1.0)
    }
}
