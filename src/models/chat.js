import { make, ref } from './common.js';

// An AI help chat; `lease`/`leaseUntil` let only one message be processed at a time.
export const Chat = make(
  'Chat',
  {
    user: ref('User', { required: true }),
    title: String,
    consentAt: Date,
    lease: { type: String, select: false },
    leaseUntil: { type: Date, select: false },
    turns: [{ _id: false, requestId: String, message: String, reply: String, createdAt: Date }],
  },
  [[{ user: 1, createdAt: -1 }, {}]],
);
