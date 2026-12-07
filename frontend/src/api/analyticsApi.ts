import { apiRequest } from "./client";
import type { ExpenseCategory } from "./expenseApi";
import { percentage } from "../utils/formatPercentage";

export type AnalyticsComparisonResponse = {
  previousMonth: string | null;
  previousTotalExpense: number | null;
  difference: number | null;
  percentageChange: string | null;
  comparisonState: "COMPARABLE" | "NO_PREVIOUS_DATA" | "BOTH_MONTHS_EMPTY" | "NO_PREVIOUS_MONTH";
};

export type AnalyticsCategoryResponse = {
  category: ExpenseCategory | null;
  totalExpense: number;
  expenseCount: number;
};

export type AnalyticsMemberResponse = {
  memberId: string;
  name: string;
  displayOrder: number;
  active: boolean;
  paidAmount: number;
  burdenAmount: number;
  exactBalance: number;
};

export type AnalyticsMonthResponse = {
  month: string;
  totalExpense: number;
  expenseCount: number;
};

export type MonthlyCategoryBreakdownItem = AnalyticsCategoryResponse & { month: string };

export type ProjectMonthlyAnalyticsResponse = {
  publicToken: string;
  scopeType: "YEAR_MONTH";
  scopeKey: string;
  currency: "JPY";
  totalExpense: number;
  expenseCount: number;
  averageBasis: "DISTINCT_EXPENSE_PARTICIPANTS";
  participantCount: number;
  averagePerPerson: number | null;
  previousMonthComparison: AnalyticsComparisonResponse;
  categoryBreakdown: AnalyticsCategoryResponse[];
  members: AnalyticsMemberResponse[];
  monthlyTrend: { startMonth: string; endMonth: string; items: AnalyticsMonthResponse[] };
};

export type AnalyticsOverviewResponse = {
  projectType: "CONTINUOUS";
  eventInclusion: "EXCLUDED";
  currency: "JPY";
  period: { startMonth: string; endMonth: string };
  includedProjectTokens: string[];
  excludedProjects: { publicToken: string; projectType: "EVENT"; reason: "EVENT_EXCLUDED" }[];
  totalExpense: number;
  expenseCount: number;
  endMonthComparison: AnalyticsComparisonResponse & { month: string; totalExpense: number };
  categoryBreakdown: AnalyticsCategoryResponse[];
  monthlyTrend: AnalyticsMonthResponse[];
  monthlyCategoryBreakdown?: MonthlyCategoryBreakdownItem[];
  projectComparison: { publicToken: string; name: string; totalExpense: number; expenseCount: number }[];
};

type ExpenseTotals = Pick<AnalyticsMonthResponse, "totalExpense" | "expenseCount">;
type ExactTotals = { totalExpense: bigint; expenseCount: bigint };
const zeroTotals: ExactTotals = { totalExpense: 0n, expenseCount: 0n };
const categoryOrder = new Map<ExpenseCategory | null, number>([
  ["FOOD", 0], ["UTILITIES", 1], ["TRANSPORTATION", 2], ["ACCOMMODATION", 3],
  ["DAILY_NECESSITIES", 4], ["ENTERTAINMENT", 5], ["OTHER", 6], [null, 7],
]);

function validTotals(item: ExpenseTotals) {
  return Number.isSafeInteger(item?.totalExpense) && item.totalExpense >= 0
    && Number.isSafeInteger(item.expenseCount) && item.expenseCount >= 0;
}

function validOverview(data: AnalyticsOverviewResponse, projectTokens: string[], startMonth: string, endMonth: string) {
  return data?.currency === "JPY" && data.projectType === "CONTINUOUS" && data.eventInclusion === "EXCLUDED"
    && data.period?.startMonth === startMonth && data.period?.endMonth === endMonth
    && validTotals(data)
    && Array.isArray(data.categoryBreakdown)
    && data.categoryBreakdown.every(row => validTotals(row) && categoryOrder.has(row.category))
    && validProjects(data, projectTokens)
    && validTrend(data.monthlyTrend, startMonth, endMonth)
    && validEndMonthComparison(data.endMonthComparison, data.monthlyTrend)
    && validOverviewTotals(data);
}

function validProjects(data: AnalyticsOverviewResponse, projectTokens: string[]) {
  const { includedProjectTokens, excludedProjects, projectComparison } = data;
  if (!Array.isArray(includedProjectTokens) || !Array.isArray(excludedProjects) || !Array.isArray(projectComparison)
    || !excludedProjects.every(project => project?.projectType === "EVENT" && project.reason === "EVENT_EXCLUDED")) {
    return false;
  }
  const requested = new Set(projectTokens);
  const returned = [...includedProjectTokens, ...excludedProjects.map(project => project.publicToken)];
  if (returned.length !== requested.size || !returned.every(token => requested.delete(token))) return false;

  const included = new Set(includedProjectTokens);
  return projectComparison.length === included.size && projectComparison.every(row =>
    validTotals(row) && typeof row.name === "string" && included.delete(row.publicToken));
}

function validMonth(month: unknown): month is string {
  return typeof month === "string" && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) && month >= "0001-01";
}

function validTrend(trend: AnalyticsMonthResponse[], startMonth: string, endMonth: string) {
  if (!Array.isArray(trend) || trend.length === 0 || trend.length > 24 || !validMonth(startMonth)) return false;
  const startIndex = calendarMonthIndex(startMonth);
  return trend.every((row, index) => validTotals(row) && validMonth(row.month)
    && calendarMonthIndex(row.month) === startIndex + index) && trend[trend.length - 1].month === endMonth;
}

function validEndMonthComparison(
  comparison: AnalyticsOverviewResponse["endMonthComparison"], trend: AnalyticsMonthResponse[],
) {
  const end = trend[trend.length - 1];
  if (comparison?.month !== end.month || comparison.totalExpense !== end.totalExpense) return false;
  const { previousMonth, previousTotalExpense, difference, percentageChange, comparisonState } = comparison;
  if (end.month === "0001-01") {
    return comparisonState === "NO_PREVIOUS_MONTH" && previousMonth === null && previousTotalExpense === null
      && difference === null && percentageChange === null;
  }
  if (!validMonth(previousMonth) || calendarMonthIndex(previousMonth) !== calendarMonthIndex(end.month) - 1
    || previousTotalExpense === null || !Number.isSafeInteger(previousTotalExpense) || previousTotalExpense < 0) {
    return false;
  }
  const prior = trend[trend.length - 2];
  if (prior && prior.totalExpense !== previousTotalExpense) return false;
  const expectedDifference = end.totalExpense - previousTotalExpense;
  if (difference !== expectedDifference) return false;
  if (previousTotalExpense === 0) {
    const expectedState = end.totalExpense === 0 ? "BOTH_MONTHS_EMPTY" : "NO_PREVIOUS_DATA";
    return comparisonState === expectedState && percentageChange === null;
  }
  return comparisonState === "COMPARABLE"
    && percentageChange === percentage(BigInt(expectedDifference), BigInt(previousTotalExpense));
}

function addTotals(totals: ExactTotals, row: ExpenseTotals): ExactTotals {
  return {
    totalExpense: totals.totalExpense + BigInt(row.totalExpense),
    expenseCount: totals.expenseCount + BigInt(row.expenseCount),
  };
}

function matchesTotals(totals: ExactTotals, row: ExpenseTotals) {
  return totals.totalExpense === BigInt(row.totalExpense) && totals.expenseCount === BigInt(row.expenseCount);
}

function validOverviewTotals(overview: AnalyticsOverviewResponse) {
  const { monthlyTrend, categoryBreakdown, projectComparison } = overview;
  return matchesTotals(monthlyTrend.reduce(addTotals, zeroTotals), overview)
    && matchesTotals(categoryBreakdown.reduce(addTotals, zeroTotals), overview)
    && matchesTotals(projectComparison.reduce(addTotals, zeroTotals), overview);
}

function calendarMonthIndex(month: string) {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
}

// Called after validating the retained overview fields and their numeric types.
function validMonthlyCategoryBreakdown(overview: AnalyticsOverviewResponse) {
  const { monthlyCategoryBreakdown, monthlyTrend, categoryBreakdown } = overview;
  if (!Array.isArray(monthlyCategoryBreakdown)) return false;
  const months = new Map(monthlyTrend.map((row, index) => [row.month, index]));
  const monthTotals = new Map<string, ExactTotals>();
  const categoryTotals = new Map<ExpenseCategory | null, ExactTotals>();
  let previousOrder = -1;
  for (const row of monthlyCategoryBreakdown) {
    if (!validTotals(row) || row.totalExpense === 0 || row.expenseCount === 0) return false;
    const monthIndex = months.get(row.month);
    const categoryIndex = categoryOrder.get(row.category);
    if (monthIndex === undefined || categoryIndex === undefined) return false;
    // Strictly increasing month/category positions also rule out duplicate rows.
    const order = monthIndex * categoryOrder.size + categoryIndex;
    if (order <= previousOrder) return false;
    previousOrder = order;

    monthTotals.set(row.month, addTotals(monthTotals.get(row.month) ?? zeroTotals, row));
    categoryTotals.set(row.category, addTotals(categoryTotals.get(row.category) ?? zeroTotals, row));
  }

  for (const row of categoryBreakdown) {
    const totals = categoryTotals.get(row.category);
    if (!totals || !matchesTotals(totals, row)) return false;
    categoryTotals.delete(row.category);
  }
  return categoryTotals.size === 0
    && monthlyTrend.every(row => matchesTotals(monthTotals.get(row.month) ?? zeroTotals, row));
}

export async function getAnalyticsOverview(projectTokens: string[], startMonth: string, endMonth: string, signal?: AbortSignal) {
  const search = new URLSearchParams({ startMonth, endMonth, projectType: "CONTINUOUS" });
  for (const token of projectTokens) search.append("projectToken", token);
  const endpoint = globalThis.__SPENDINGMATE_PORTFOLIO_DEMO__ ? "/api/demo/analytics" : "/api/analytics";
  const data = await apiRequest<AnalyticsOverviewResponse>(`${endpoint}?${search.toString()}`, { signal });
  if (!validOverview(data, projectTokens, startMonth, endMonth)
    || (Object.hasOwn(data, "monthlyCategoryBreakdown") && !validMonthlyCategoryBreakdown(data))) {
    throw new Error("Invalid Analytics overview.");
  }
  return data;
}

export function getProjectMonthlyAnalytics(
  publicToken: string,
  month: string,
  trendMonths = 6,
  signal?: AbortSignal,
): Promise<ProjectMonthlyAnalyticsResponse> {
  const search = new URLSearchParams({ month, trendMonths: String(trendMonths) });
  return apiRequest<ProjectMonthlyAnalyticsResponse>(
    `/api/projects/${encodeURIComponent(publicToken)}/analytics?${search.toString()}`,
    { signal },
  );
}
