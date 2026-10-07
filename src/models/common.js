// Shared schema helpers for every model file. Every model is made with `make`, so all of them have `timestamps: true`
// (`createdAt`, `updatedAt`) and `strict: 'throw'` (unknown fields are an error, not silently dropped).
import mongoose from 'mongoose';

export const { Schema } = mongoose;

/** An ObjectId reference to another model, e.g. `ref('User', { required: true })`. */
export const ref = (model, extra = {}) => ({ type: Schema.Types.ObjectId, ref: model, ...extra });

/** Registers a model: `fields` is the schema definition, `indexes` a list of `[keys, options]` pairs. */
export const make = (name, fields, indexes = []) => {
  const schema = new Schema(fields, { timestamps: true, strict: 'throw' });
  for (const [key, options] of indexes) schema.index(key, options);
  return mongoose.model(name, schema);
};

/** GeoJSON point: `{ type: 'Point', coordinates: [longitude, latitude] }`. */
export const point = new Schema(
  { type: { type: String, enum: ['Point'], default: 'Point' }, coordinates: { type: [Number], required: true } },
  { _id: false },
);

export const address = new Schema(
  { line1: String, city: String, state: String, postalCode: String, country: String },
  { _id: false },
);

// Unique only where the value is set: mobile-OTP users have no email, email users may have no mobile.
export const uniqueWhenSet = (field) => [
  { [field]: 1 },
  { unique: true, partialFilterExpression: { [field]: { $type: 'string' } } },
];
