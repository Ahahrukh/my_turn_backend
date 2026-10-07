import { make, ref } from './common.js';

// A provider-published appointment slot (legacy slot booking, see the appointments module).
export const Slot = make(
  'Slot',
  {
    provider: ref('Provider', { required: true }),
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    status: { type: String, enum: ['available', 'booked', 'cancelled'], default: 'available' },
  },
  [
    [{ provider: 1, startAt: 1 }, { unique: true }],
    [{ provider: 1, status: 1, startAt: 1 }, {}],
  ],
);
