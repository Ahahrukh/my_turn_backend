import { Schema, make } from './common.js';

// `requiredDocuments`: what business onboarding asks for (each `key` is a documentType; `required: false` = optional).
// `recommendation`: the "before you come" advice copied onto every token of a business of this type.
// `defaultServices`: the starter menu (name, minutes, price) a new business of this type gets, prices editable.
const requiredDocument = new Schema(
  {
    key: { type: String, required: true },
    label: { type: String, required: true },
    required: { type: Boolean, default: true },
    help: String,
  },
  { _id: false },
);

const defaultService = new Schema(
  {
    name: { type: String, required: true },
    durationMinutes: { type: Number, required: true },
    pricePaise: { type: Number, required: true },
    isFollowUp: { type: Boolean, default: false },
  },
  { _id: false },
);

export const ProviderType = make('ProviderType', {
  key: { type: String, unique: true },
  label: String,
  active: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 100 },
  recommendation: String,
  requiredDocuments: { type: [requiredDocument], default: undefined },
  defaultServices: { type: [defaultService], default: undefined },
});
