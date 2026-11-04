// Demo data for local testing: approved providers of every type around a point, with bookable slots.
// Also fills open slots for EVERY approved provider (next 30 days, 09:00–21:00 IST) and gives
// every user without one a free annual membership, so the whole booking flow can be tested.
// Queue demo: every demo business is approved, switched on (isAvailable) and accepts tokens with realistic opening
// hours, in 10-minute automatic slots (the only slot length). Demo doctors work two sessions every day (10:00–13:00 and
// 17:00–20:00), and every doctor (plus every third other business) gets offline (walk-in) bookings filling the start
// of today's sessions: with 10:00–11:10 taken, customers see "Next 11:10". Each token gets a TKN###MT code. Tokens
// whose slot has passed are completed, the one in its slot now is being served, the rest wait.
// Safe to re-run: providers are matched by owner email, slots only fill gaps, memberships aren't duplicated, hours are
// only set where none are saved (doctors: where no sessions are saved), and a business's queue is only created when it
// has no tokens today.
//   npm run seed:demo                     -> around Bengaluru (12.9220, 77.6487)
//   DEMO_LAT=28.61 DEMO_LNG=77.21 npm run seed:demo   -> around any other point
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../src/config/database.js';
import { User, Provider, ProviderType, Slot, Plan, PaymentOrder, Subscription, Token } from '../src/models/index.js';
import { nextSequence, nextPublicId, prepareTokenCounter } from '../src/common/counters.js';
import { tokenCodeFor, todayOf } from '../src/modules/queue/queue.logic.js';
import { sessionsFor } from '../src/modules/businesses/hours.js';
import { slotMinutesOf } from '../src/modules/businesses/slots.js';
import { now as clockNow, toTime, zonedDate } from '../src/common/time.js';
import { ensureBusinessCode } from '../src/modules/businesses/businesses.service.js';

const DEMO_PASSWORD = 'Test@12345';
const DOCTORS = [
  // [name, specialty, years, fee in rupees, bio, north offset km, east offset km, street]
  [
    'Dr. Ananya Rao',
    'cardiology',
    14,
    800,
    'Interventional cardiologist focused on prevention and heart-failure care.',
    0.6,
    0.4,
    '12 Lake View Road',
  ],
  [
    'Dr. Rohan Mehta',
    'general_medicine',
    9,
    400,
    'Family physician for everyday illness, check-ups and chronic care.',
    -0.8,
    1.1,
    '5 Market Street',
  ],
  [
    'Dr. Sana Khan',
    'dermatology',
    11,
    700,
    'Skin, hair and nail specialist; acne, eczema and cosmetic dermatology.',
    1.9,
    -1.2,
    '48 Garden Avenue',
  ],
  [
    'Dr. Vikram Iyer',
    'orthopedics',
    17,
    900,
    'Joint-replacement and sports-injury surgeon.',
    -2.4,
    -0.7,
    '21 Temple Road',
  ],
  [
    'Dr. Priya Nair',
    'pediatrics',
    8,
    500,
    'Child health, vaccinations and growth monitoring.',
    2.8,
    2.2,
    '3 Park Lane',
  ],
  [
    'Dr. Meera Kapoor',
    'gynecology',
    13,
    750,
    'Women’s health, pregnancy care and fertility advice.',
    -3.5,
    1.8,
    '90 Hill Crescent',
  ],
  [
    'Dr. Arjun Das',
    'dentistry',
    7,
    350,
    'Dental check-ups, root canals and smile design.',
    4.1,
    -2.6,
    '17 Station Road',
  ],
  [
    'Dr. Kavya Reddy',
    'ent',
    10,
    600,
    'Ear, nose and throat specialist; sinus, hearing and voice care.',
    -4.6,
    -3.1,
    '66 Church Street',
  ],
  ['Dr. Imran Sheikh', 'ophthalmology', 15, 650, 'Cataract, LASIK and general eye care.', 5.7, 3.4, '8 Ring Road'],
  [
    'Dr. Neha Joshi',
    'neurology',
    12,
    1000,
    'Headache, epilepsy and stroke-recovery specialist.',
    -6.2,
    4.3,
    '34 Science Avenue',
  ],
  [
    'Dr. Karan Malhotra',
    'endocrinology',
    9,
    850,
    'Diabetes, thyroid and hormone disorders.',
    7.3,
    -4.4,
    '59 Central Boulevard',
  ],
  [
    'Dr. Fatima Ali',
    'psychiatry',
    10,
    900,
    'Anxiety, depression and sleep; therapy and medication.',
    -8.0,
    -2.0,
    '27 Quiet Lane',
  ],
];
// Other provider types (seeded by scripts/seed.js). Same columns, with the type first.
const SERVICES = [
  // [type, name, specialty, years, fee in rupees, bio, north offset km, east offset km, street]
  [
    'barber',
    'Sharp Edge Barbers',
    'haircut',
    8,
    250,
    'Classic and modern haircuts, fades and kids’ cuts.',
    0.9,
    -0.5,
    '14 Brigade Lane',
  ],
  [
    'barber',
    'The Beard Room',
    'beard_grooming',
    6,
    200,
    'Beard trims, hot-towel shaves and shape-ups.',
    -1.3,
    0.8,
    '7 Cross Road',
  ],
  [
    'barber',
    'Kings Grooming Studio',
    'hair_colour',
    11,
    600,
    'Men’s grooming with hair colour and grey coverage.',
    2.2,
    1.6,
    '33 Mall Road',
  ],
  [
    'salon',
    'Glow Beauty Salon',
    'skin_care',
    9,
    900,
    'Facials, clean-ups and skin treatments.',
    0.4,
    1.3,
    '22 Rose Street',
  ],
  [
    'salon',
    'Lush Hair & Nails',
    'nail_care',
    5,
    500,
    'Manicures, pedicures, gel and nail art.',
    -0.7,
    -1.4,
    '9 Lavender Lane',
  ],
  [
    'salon',
    'Mirror Unisex Salon',
    'hair_styling',
    12,
    700,
    'Cuts, blow-dries, styling and occasion looks.',
    1.6,
    -2.1,
    '51 Main Road',
  ],
  [
    'mobile_service',
    'QuickFix Mobile Care',
    'phone_repair',
    7,
    300,
    'Screen, battery and charging-port repairs for most phones.',
    -0.5,
    0.3,
    '3 Tech Park Road',
  ],
  [
    'mobile_service',
    'Laptop Clinic',
    'laptop_repair',
    10,
    500,
    'Laptop diagnostics, screen and keyboard replacement, data backup.',
    1.2,
    0.9,
    '18 Silicon Street',
  ],
  [
    'mobile_service',
    'HomeServe Appliance Repair',
    'appliance_repair',
    13,
    400,
    'Washing machine, fridge and microwave repair.',
    -1.9,
    -1.0,
    '40 Service Road',
  ],
  [
    'lab',
    'CarePlus Diagnostics',
    'blood_test',
    15,
    350,
    'Blood tests and home sample collection.',
    0.7,
    -1.0,
    '11 Health Avenue',
  ],
  [
    'lab',
    'ClearScan Imaging Centre',
    'imaging',
    12,
    1200,
    'X-ray, ultrasound and CT scans.',
    -1.1,
    1.9,
    '26 Hospital Road',
  ],
  [
    'lab',
    'WellCheck Labs',
    'health_checkup',
    9,
    1500,
    'Full-body and preventive health check-up packages.',
    2.5,
    -0.4,
    '62 Wellness Street',
  ],
];
const PROVIDERS = [...DOCTORS.map((row) => ['doctor', ...row]), ...SERVICES];

// Opening hours per type: [open, close, break start, break end, closed weekdays (0 = Sunday)], and minutes per customer.
const HOURS = {
  doctor: ['09:00', '21:00', '14:00', '15:00', [0]],
  barber: ['09:00', '21:30', null, null, []],
  salon: ['10:00', '21:00', null, null, [1]],
  mobile_service: ['10:00', '20:00', '13:30', '14:00', [0]],
  lab: ['07:00', '20:00', null, null, []],
};
const AVG_MINUTES = { doctor: 12, barber: 20, salon: 30, mobile_service: 25, lab: 8 };
// Doctors: two sessions every day.
const DOCTOR_SESSIONS = [
  { start: '10:00', end: '13:00' },
  { start: '17:00', end: '20:00' },
];
const doctorHours = () =>
  [0, 1, 2, 3, 4, 5, 6].map((day) => ({
    day,
    isClosed: false,
    open: '10:00',
    close: '20:00',
    sessions: DOCTOR_SESSIONS,
  }));
// Offline bookings created at the start of each of today's sessions (session 1, session 2…): 10:00–11:10 for doctors.
const OFFLINE_FILL = { doctor: [7, 3], default: [5] };
const hoursFor = (type) => {
  const [open, close, breakStart, breakEnd, closed] = HOURS[type];
  return [0, 1, 2, 3, 4, 5, 6].map((day) =>
    closed.includes(day)
      ? { day, isClosed: true }
      : { day, isClosed: false, open, close, ...(breakStart ? { breakStart, breakEnd } : {}) },
  );
};
const WALK_INS = [
  'Rahul Sharma',
  'Priya Verma',
  'Amit Negi',
  'Sneha Rawat',
  'Vikas Bisht',
  'Pooja Thapa',
  'Arjun Gupta',
  'Neha Joshi',
  'Karan Singh',
  'Ritu Chauhan',
];
const KM_PER_DEG_LAT = 111.32;
const emailFor = (name) =>
  `${name
    .toLowerCase()
    .replace(/^dr\.?\s*/, '')
    .replace(/[^a-z]+/g, '.')}@demo.myturn.test`;

export async function seedDemo({ lat = 12.922, lng = 77.6487 } = {}) {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 12);
  const kmPerDegLng = KM_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  const demoBusinesses = [];
  for (const [type, name, specialty, experienceYears, fee, bio, north, east, street] of PROVIDERS) {
    const email = emailFor(name);
    const owner = await User.findOneAndUpdate(
      { email },
      {
        $setOnInsert: {
          email,
          passwordHash,
          roles: [type === 'doctor' ? 'doctor' : 'provider'],
          name,
          referralCode: randomBytes(6).toString('hex').toUpperCase(),
          profileCompleted: true,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    if (!owner.myTurnId)
      await User.updateOne(
        { _id: owner._id, myTurnId: { $exists: false } },
        { $set: { myTurnId: await nextPublicId('user', 'MT') } },
      );
    const coordinates = [
      Number((lng + east / kmPerDegLng).toFixed(6)),
      Number((lat + north / KM_PER_DEG_LAT).toFixed(6)),
    ];
    const business = await Provider.findOneAndUpdate(
      { owner: owner._id },
      {
        $set: { status: 'approved', isAvailable: true, slotMinutes: 10, location: { type: 'Point', coordinates } },
        $setOnInsert: {
          owner: owner._id,
          type,
          name,
          specialties: [specialty],
          bio,
          experienceYears,
          consultationFeePaise: fee * 100,
          timezone: 'Asia/Kolkata',
          clinicPhotoUrls: [],
          address: { line1: street, city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    await Provider.updateOne(
      { _id: business._id, hours: { $exists: false } },
      {
        $set: {
          hours: type === 'doctor' ? doctorHours() : hoursFor(type),
          avgServiceMinutes: AVG_MINUTES[type],
          isAcceptingTokens: true,
          rating: Number((3.8 + ((name.length * 7) % 12) / 10).toFixed(1)),
        },
      },
    );
    if (type === 'doctor')
      await Provider.updateOne(
        { _id: business._id, 'hours.0.sessions': { $exists: false } },
        { $set: { hours: doctorHours() } },
      );
    await ensureBusinessCode(business);
    demoBusinesses.push(business._id);
  }
  let liveQueues = 0;
  for (const [index, id] of demoBusinesses.entries())
    if ((index < DOCTORS.length || index % 3 === 0) && (await seedTodayQueue(id, index))) liveQueues++;
  const providers = await Provider.find({ status: 'approved' }).select('_id').lean();
  let slotsAdded = 0;
  for (const { _id } of providers) slotsAdded += await fillSlots(_id);
  return {
    doctors: DOCTORS.length,
    otherProviders: SERVICES.length,
    approvedProviders: providers.length,
    slotsAdded,
    liveQueues,
    membershipsGranted: await grantMemberships(),
    around: [lat, lng],
  };
}

/**
 * Today's offline (walk-in) bookings for one business, in consecutive slots from the start of each session (see
 * OFFLINE_FILL). Slots already over are completed, the slot running now is being served, later ones wait.
 * Skipped if the business has tokens today or is closed today.
 */
async function seedTodayQueue(businessId, index) {
  const business = await Provider.findById(businessId).lean();
  const day = todayOf(business);
  if (await Token.exists({ business: businessId, serviceDay: day })) return false;
  const sessions = sessionsFor(business, day);
  if (!sessions.length) return false;
  const step = slotMinutesOf(business),
    now = clockNow().getTime();
  const fill = OFFLINE_FILL[business.type] ?? OFFLINE_FILL.default;
  const counterKey = await prepareTokenCounter(businessId, day);
  const recommendation = (await ProviderType.findOne({ key: business.type }).select('recommendation').lean())
    ?.recommendation;
  const codes = [];
  let current,
    n = 0;
  for (const [i, session] of sessions.entries()) {
    for (let k = 0; k < (fill[i] ?? 0) && session.start + (k + 1) * step <= session.end; k++, n++) {
      const minutes = session.start + k * step;
      const slotStart = zonedDate(day, minutes, business.timezone || 'Asia/Kolkata'),
        slotEnd = new Date(slotStart.getTime() + step * 60000);
      const status = slotEnd.getTime() <= now ? 'completed' : slotStart.getTime() <= now ? 'called' : 'waiting';
      const tokenNumber = await nextSequence(counterKey);
      const tokenCode = tokenCodeFor(business, tokenNumber);
      codes.push(tokenCode);
      const token = await Token.create({
        business: businessId,
        customerName: WALK_INS[(n + index) % WALK_INS.length],
        isWalkIn: true,
        type: 'queue',
        serviceDay: day,
        tokenNumber,
        tokenCode,
        recommendation,
        slot: toTime(minutes),
        slotStart,
        slotEnd,
        status,
        active: status !== 'completed',
        ...(status !== 'waiting' ? { calledAt: slotStart } : {}),
        ...(status === 'completed' ? { completedAt: slotEnd } : {}),
      });
      if (status === 'called') current = token;
    }
  }
  if (current)
    await Provider.updateOne(
      { _id: businessId },
      {
        $set: { currentToken: current.tokenNumber, currentTokenDay: day, currentTokenId: current._id, isPaused: false },
      },
    );
  return true;
}

const DAY = 24 * 3600000;
const IST_OFFSET_MIN = 330;

/** 30-minute open slots 09:00–21:00 IST for the next 30 days, skipping any time that overlaps an existing slot. */
async function fillSlots(providerId, days = 30) {
  const now = new Date();
  const startOfTodayIst = new Date(
    Math.floor((now.getTime() + IST_OFFSET_MIN * 60000) / DAY) * DAY - IST_OFFSET_MIN * 60000,
  );
  const until = new Date(startOfTodayIst.getTime() + days * DAY);
  const existing = await Slot.find({
    provider: providerId,
    status: { $ne: 'cancelled' },
    startAt: { $lt: until },
    endAt: { $gt: now },
  })
    .select('startAt endAt')
    .lean();
  const overlaps = (a, b) => existing.some((s) => s.startAt < b && s.endAt > a);
  const slots = [];
  for (let d = 0; d < days; d++) {
    for (let m = 9 * 60; m < 21 * 60; m += 30) {
      const startAt = new Date(startOfTodayIst.getTime() + d * DAY + m * 60000);
      const endAt = new Date(startAt.getTime() + 30 * 60000);
      if (startAt > now && !overlaps(startAt, endAt))
        slots.push({ provider: providerId, startAt, endAt, status: 'available' });
    }
  }
  if (!slots.length) return 0;
  const res = await Slot.bulkWrite(
    slots.map((s) => ({
      updateOne: { filter: { provider: s.provider, startAt: s.startAt }, update: { $setOnInsert: s }, upsert: true },
    })),
  );
  return res.upsertedCount;
}

/** Free 12-month membership (recorded as a ₹0 "complimentary" order) for every user without an active one. */
async function grantMemberships() {
  const plan =
    (await Plan.findOne({ key: 'annual' }).lean()) ??
    (await Plan.findOne({ active: true }).sort({ durationMonths: -1 }).lean());
  if (!plan) throw new Error('No plans found: run `npm run seed` first');
  const now = new Date();
  const covered = await Subscription.distinct('user', {
    status: 'active',
    startAt: { $lte: now },
    endAt: { $gt: now },
  });
  const users = await User.find({ _id: { $nin: covered } })
    .select('_id')
    .lean();
  for (const { _id: user } of users) {
    const endAt = new Date(now);
    endAt.setMonth(endAt.getMonth() + 12);
    const order = await PaymentOrder.create({
      user,
      status: 'paid',
      plan: plan._id,
      planKey: plan.key,
      durationMonths: 12,
      amountPaise: 0,
      originalAmountPaise: plan.amountPaise,
      currency: 'INR',
      couponCode: 'DEMO',
      method: 'complimentary',
    });
    await Subscription.create({
      user,
      order: order._id,
      plan: plan._id,
      planKey: plan.key,
      startAt: now,
      endAt,
      durationMonths: 12,
      couponCode: 'DEMO',
      amountPaise: 0,
      paymentMethod: 'complimentary',
      status: 'active',
    });
  }
  return users.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await connectDatabase();
    const lat = process.env.DEMO_LAT ? Number(process.env.DEMO_LAT) : undefined;
    const lng = process.env.DEMO_LNG ? Number(process.env.DEMO_LNG) : undefined;
    console.log(await seedDemo({ lat, lng }));
  } finally {
    await mongoose.disconnect();
  }
}
