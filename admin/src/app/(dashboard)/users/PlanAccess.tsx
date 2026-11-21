'use client';

import { useState } from "react";
import { addMonths, addYears, format } from "date-fns";
import { toast } from "sonner";
import { authFetch } from "@/hooks/useAuth";
import { PLAN_META, formatDate, type User } from "./userShared";

type PaidPlan = "builder_pro" | "founder";

const PAID_PLANS: PaidPlan[] = ["builder_pro", "founder"];

const PRESETS: [string, (d: Date) => Date][] = [
    ["+1 month", d => addMonths(d, 1)],
    ["+3 months", d => addMonths(d, 3)],
    ["+1 year", d => addYears(d, 1)],
];

const toDateInput = (d: Date) => format(d, "yyyy-MM-dd");
// Access lasts through the whole chosen day, in the admin's timezone
const endOfDay = (value: string) => new Date(`${value}T23:59:59`);

interface PlanAccessProps {
    user: User;
    paysThroughDodo: boolean;
    /** The current grant already gets monthly credits */
    hasMonthlyCredits: boolean;
    now: number;
    apiUrl: string | undefined;
    token: string | null;
    onUpdated: (user: User) => void;
}

const PlanAccess = ({ user, paysThroughDodo, hasMonthlyCredits, now, apiUrl, token, onUpdated }: PlanAccessProps) => {
    const current = user.plan && user.plan !== "free" ? user.plan : null;
    // Presets extend an existing grant from its end date, a new one from today
    const [base] = useState(() => {
        const end = current && user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null;
        return end && end.getTime() > Date.now() ? end : new Date();
    });
    const [plan, setPlan] = useState<PaidPlan>(current ?? "builder_pro");
    const [until, setUntil] = useState(() => toDateInput(addMonths(base, 1)));
    const [monthlyCredits, setMonthlyCredits] = useState(current ? hasMonthlyCredits : true);
    const [saving, setSaving] = useState(false);
    const [confirmRevoke, setConfirmRevoke] = useState(false);

    if (paysThroughDodo) {
        return (
            <div className="rounded-xl border border-gray-200 bg-gray-50/60 px-4 py-3 text-sm text-gray-600" data-testid="plan-access">
                {current ? PLAN_META[current].label : "This plan"} is paid through Dodo. Change or cancel it from the Dodo dashboard.
            </div>
        );
    }

    const save = async (body: Record<string, unknown>, success: string) => {
        setSaving(true);
        try {
            const res = await authFetch(`${apiUrl}/admin/users/${user._id}/plan`, token, {
                method: "PUT",
                body: JSON.stringify(body),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast.error(data.message || "Couldn't update the plan");
                return;
            }
            onUpdated(data.user);
            if (data.creditError) toast.warning(data.creditError);
            else toast.success(success);
        } catch (err) {
            console.error("Error updating plan:", err);
            toast.error("Couldn't update the plan");
        } finally {
            setSaving(false);
            setConfirmRevoke(false);
        }
    };

    const meta = PLAN_META[plan];
    const expiry = endOfDay(until);
    const validUntil = !Number.isNaN(expiry.getTime()) && expiry.getTime() > now;

    const grant = () =>
        save(
            { plan, expiresAt: expiry.toISOString(), monthlyCredits },
            `${meta.label} granted until ${formatDate(expiry.toISOString())}`
        );

    const labelClass = "block text-xs font-medium text-gray-500 mb-1.5";

    return (
        <div className="rounded-xl border border-gray-200 bg-gray-50/60 p-4 space-y-4" data-testid="plan-access">
            {current && (
                <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-gray-200/70">
                    <p className="text-sm text-gray-700">
                        <span className="font-medium text-gray-900">{PLAN_META[current].label}</span> granted until{" "}
                        <span className="font-medium text-gray-900">{formatDate(user.subscriptionExpiresAt)}</span>
                    </p>
                    {confirmRevoke ? (
                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => setConfirmRevoke(false)}
                                disabled={saving}
                                className="px-2.5 py-1 rounded-md text-xs font-medium text-gray-600 hover:bg-gray-100"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={() => save({ plan: "free" }, "Plan revoked")}
                                disabled={saving}
                                className="px-2.5 py-1 rounded-md text-xs font-medium bg-red-500 text-white hover:bg-red-600 disabled:opacity-60"
                            >
                                Revoke now
                            </button>
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => setConfirmRevoke(true)}
                            disabled={saving}
                            className="px-2.5 py-1 rounded-md text-xs font-medium border border-red-200 bg-white text-red-600 hover:bg-red-50"
                        >
                            Revoke access
                        </button>
                    )}
                    {confirmRevoke && (
                        <p className="w-full text-xs text-gray-500">They drop to Free right away. Credits already added stay.</p>
                    )}
                </div>
            )}

            <fieldset>
                <legend className={labelClass}>Plan</legend>
                <div className="grid grid-cols-2 gap-2">
                    {PAID_PLANS.map(id => (
                        <label
                            key={id}
                            className={`flex items-center justify-center px-3 py-2 rounded-lg border text-sm font-medium cursor-pointer transition-colors has-focus-visible:ring-2 has-focus-visible:ring-teal-500 ${plan === id
                                ? "border-teal-500 bg-teal-50 text-teal-700"
                                : "border-gray-200 bg-white text-gray-700 hover:border-gray-300"
                                }`}
                        >
                            <input
                                type="radio"
                                name={`plan-${user._id}`}
                                value={id}
                                checked={plan === id}
                                onChange={() => setPlan(id)}
                                className="sr-only"
                            />
                            {PLAN_META[id].label}
                        </label>
                    ))}
                </div>
            </fieldset>

            <div>
                <label htmlFor={`plan-until-${user._id}`} className={labelClass}>Access until (end of day)</label>
                <input
                    id={`plan-until-${user._id}`}
                    type="date"
                    value={until}
                    min={toDateInput(new Date(now))}
                    onChange={e => setUntil(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-900 focus:outline-none focus:border-teal-500 focus:ring-1 focus:ring-teal-500"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                    {PRESETS.map(([label, add]) => (
                        <button
                            key={label}
                            type="button"
                            onClick={() => setUntil(toDateInput(add(base)))}
                            className="px-2 py-0.5 rounded-md bg-white border border-gray-200 text-xs text-gray-600 hover:border-teal-400 hover:text-teal-700"
                        >
                            {label}
                        </button>
                    ))}
                </div>
                {!validUntil && <p className="text-xs text-red-600 mt-1.5">Pick a date from today on.</p>}
            </div>

            <label className="flex items-start gap-2.5 text-sm text-gray-700 cursor-pointer">
                <input
                    type="checkbox"
                    checked={monthlyCredits}
                    onChange={e => setMonthlyCredits(e.target.checked)}
                    className="mt-0.5 accent-teal-600"
                />
                <span>
                    Include monthly credits
                    <span className="block text-xs text-gray-500">
                        {current && hasMonthlyCredits
                            ? "Keeps the current monthly schedule; the next grant uses the plan picked above."
                            : `Adds ${meta.credits} now and every month until access ends.`}{" "}
                        A balance above {meta.rolloverCap} is trimmed before each grant, the same as paid plans.
                    </span>
                </span>
            </label>

            <button
                type="button"
                onClick={grant}
                disabled={saving || !validUntil}
                className="w-full inline-flex items-center justify-center px-4 py-2.5 rounded-lg text-sm font-medium bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
                {saving ? "Saving…" : current ? "Update access" : `Grant ${meta.label}`}
            </button>
        </div>
    );
};

export default PlanAccess;
