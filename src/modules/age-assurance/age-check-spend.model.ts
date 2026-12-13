import { Schema } from 'mongoose';

/** Plan 22: age checks started per calendar month (UTC), `_id` = `YYYY-MM`, for AGE_CHECK_MONTHLY_BUDGET. */
export const ageCheckSpendSchema = new Schema(
  {
    _id: { type: String, required: true },
    checks: { type: Number, required: true, default: 0 },
  },
  { strict: 'throw', versionKey: false },
);
