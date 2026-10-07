// Document id helpers. Ids arrive as strings, ObjectIds or populated values; compare and convert them through these.
import mongoose from 'mongoose';

/** Whether two ids (strings or ObjectIds) are the same. */
export const sameId = (a, b) => String(a) === String(b);

/** An ObjectId from a string or ObjectId. Aggregation pipelines do not cast, so `$match` on an id needs one. */
export const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));
