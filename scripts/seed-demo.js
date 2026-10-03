// Demo data for local testing: approved providers of every type around a point, with bookable slots.
// Also fills open slots for EVERY approved provider (next 30 days, 09:00–21:00 IST) and gives
// every user without one a free annual membership, so the whole booking flow can be tested.
// Safe to re-run: providers are matched by owner email, slots only fill gaps, memberships aren't duplicated.
//   npm run seed:demo                     -> around Bengaluru (12.9220, 77.6487)
//   DEMO_LAT=28.61 DEMO_LNG=77.21 npm run seed:demo   -> around any other point
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../src/config/database.js';
import { User, Provider, Slot, Plan, PaymentOrder, Subscription } from '../src/models/index.js';

const DEMO_PASSWORD = 'Test@12345';
const DOCTORS = [
  // [name, specialty, years, fee in rupees, bio, north offset km, east offset km, street]
  ['Dr. Ananya Rao', 'cardiology', 14, 800, 'Interventional cardiologist focused on prevention and heart-failure care.', 0.6, 0.4, '12 Lake View Road'],
  ['Dr. Rohan Mehta', 'general_medicine', 9, 400, 'Family physician for everyday illness, check-ups and chronic care.', -0.8, 1.1, '5 Market Street'],
  ['Dr. Sana Khan', 'dermatology', 11, 700, 'Skin, hair and nail specialist; acne, eczema and cosmetic dermatology.', 1.9, -1.2, '48 Garden Avenue'],
  ['Dr. Vikram Iyer', 'orthopedics', 17, 900, 'Joint-replacement and sports-injury surgeon.', -2.4, -0.7, '21 Temple Road'],
  ['Dr. Priya Nair', 'pediatrics', 8, 500, 'Child health, vaccinations and growth monitoring.', 2.8, 2.2, '3 Park Lane'],
  ['Dr. Meera Kapoor', 'gynecology', 13, 750, 'Women’s health, pregnancy care and fertility advice.', -3.5, 1.8, '90 Hill Crescent'],
  ['Dr. Arjun Das', 'dentistry', 7, 350, 'Dental check-ups, root canals and smile design.', 4.1, -2.6, '17 Station Road'],
  ['Dr. Kavya Reddy', 'ent', 10, 600, 'Ear, nose and throat specialist; sinus, hearing and voice care.', -4.6, -3.1, '66 Church Street'],
  ['Dr. Imran Sheikh', 'ophthalmology', 15, 650, 'Cataract, LASIK and general eye care.', 5.7, 3.4, '8 Ring Road'],
  ['Dr. Neha Joshi', 'neurology', 12, 1000, 'Headache, epilepsy and stroke-recovery specialist.', -6.2, 4.3, '34 Science Avenue'],
  ['Dr. Karan Malhotra', 'endocrinology', 9, 850, 'Diabetes, thyroid and hormone disorders.', 7.3, -4.4, '59 Central Boulevard'],
  ['Dr. Fatima Ali', 'psychiatry', 10, 900, 'Anxiety, depression and sleep; therapy and medication.', -8.0, -2.0, '27 Quiet Lane'],
];
// Other provider types (seeded by scripts/seed.js). Same columns, with the type first.
const SERVICES = [
  // [type, name, specialty, years, fee in rupees, bio, north offset km, east offset km, street]
  ['barber', 'Sharp Edge Barbers', 'haircut', 8, 250, 'Classic and modern haircuts, fades and kids’ cuts.', 0.9, -0.5, '14 Brigade Lane'],
  ['barber', 'The Beard Room', 'beard_grooming', 6, 200, 'Beard trims, hot-towel shaves and shape-ups.', -1.3, 0.8, '7 Cross Road'],
  ['barber', 'Kings Grooming Studio', 'hair_colour', 11, 600, 'Men’s grooming with hair colour and grey coverage.', 2.2, 1.6, '33 Mall Road'],
  ['salon', 'Glow Beauty Salon', 'skin_care', 9, 900, 'Facials, clean-ups and skin treatments.', 0.4, 1.3, '22 Rose Street'],
  ['salon', 'Lush Hair & Nails', 'nail_care', 5, 500, 'Manicures, pedicures, gel and nail art.', -0.7, -1.4, '9 Lavender Lane'],
  ['salon', 'Mirror Unisex Salon', 'hair_styling', 12, 700, 'Cuts, blow-dries, styling and occasion looks.', 1.6, -2.1, '51 Main Road'],
  ['mobile_service', 'QuickFix Mobile Care', 'phone_repair', 7, 300, 'Screen, battery and charging-port repairs for most phones.', -0.5, 0.3, '3 Tech Park Road'],
  ['mobile_service', 'Laptop Clinic', 'laptop_repair', 10, 500, 'Laptop diagnostics, screen and keyboard replacement, data backup.', 1.2, 0.9, '18 Silicon Street'],
  ['mobile_service', 'HomeServe Appliance Repair', 'appliance_repair', 13, 400, 'Washing machine, fridge and microwave repair.', -1.9, -1.0, '40 Service Road'],
  ['lab', 'CarePlus Diagnostics', 'blood_test', 15, 350, 'Blood tests and home sample collection.', 0.7, -1.0, '11 Health Avenue'],
  ['lab', 'ClearScan Imaging Centre', 'imaging', 12, 1200, 'X-ray, ultrasound and CT scans.', -1.1, 1.9, '26 Hospital Road'],
  ['lab', 'WellCheck Labs', 'health_checkup', 9, 1500, 'Full-body and preventive health check-up packages.', 2.5, -0.4, '62 Wellness Street'],
];
const PROVIDERS = [...DOCTORS.map(row => ['doctor', ...row]), ...SERVICES];

const KM_PER_DEG_LAT = 111.32;
const emailFor = name => `${name.toLowerCase().replace(/^dr\.?\s*/, '').replace(/[^a-z]+/g, '.')}@demo.myturn.test`;

export async function seedDemo({ lat = 12.922, lng = 77.6487 } = {}) {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 12);
  const kmPerDegLng = KM_PER_DEG_LAT * Math.cos(lat * Math.PI / 180);
  for (const [type, name, specialty, experienceYears, fee, bio, north, east, street] of PROVIDERS) {
    const email = emailFor(name);
    const owner = await User.findOneAndUpdate(
      { email },
      { $setOnInsert: { email, passwordHash, roles: [type === 'doctor' ? 'doctor' : 'provider'], name, referralCode: randomBytes(6).toString('hex').toUpperCase(), profileCompleted: true } },
      { upsert: true, returnDocument: 'after' },
    );
    const coordinates = [Number((lng + east / kmPerDegLng).toFixed(6)), Number((lat + north / KM_PER_DEG_LAT).toFixed(6))];
    await Provider.findOneAndUpdate(
      { owner: owner._id },
      {
        $set: { status: 'approved', location: { type: 'Point', coordinates } },
        $setOnInsert: {
          owner: owner._id, type, name, specialties: [specialty], bio, experienceYears,
          consultationFeePaise: fee * 100, timezone: 'Asia/Kolkata', clinicPhotoUrls: [],
          address: { line1: street, city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
  }
  const providers = await Provider.find({ status: 'approved' }).select('_id').lean();
  let slotsAdded = 0;
  for (const { _id } of providers) slotsAdded += await fillSlots(_id);
  return { doctors: DOCTORS.length, otherProviders: SERVICES.length, approvedProviders: providers.length, slotsAdded, membershipsGranted: await grantMemberships(), around: [lat, lng] };
}

const DAY = 24 * 3600000;
const IST_OFFSET_MIN = 330;

/** 30-minute open slots 09:00–21:00 IST for the next 30 days, skipping any time that overlaps an existing slot. */
async function fillSlots(providerId, days = 30) {
  const now = new Date();
  const startOfTodayIst = new Date(Math.floor((now.getTime() + IST_OFFSET_MIN * 60000) / DAY) * DAY - IST_OFFSET_MIN * 60000);
  const until = new Date(startOfTodayIst.getTime() + days * DAY);
  const existing = await Slot.find({ provider: providerId, status: { $ne: 'cancelled' }, startAt: { $lt: until }, endAt: { $gt: now } }).select('startAt endAt').lean();
  const overlaps = (a, b) => existing.some(s => s.startAt < b && s.endAt > a);
  const slots = [];
  for (let d = 0; d < days; d++) {
    for (let m = 9 * 60; m < 21 * 60; m += 30) {
      const startAt = new Date(startOfTodayIst.getTime() + d * DAY + m * 60000);
      const endAt = new Date(startAt.getTime() + 30 * 60000);
      if (startAt > now && !overlaps(startAt, endAt)) slots.push({ provider: providerId, startAt, endAt, status: 'available' });
    }
  }
  if (!slots.length) return 0;
  const res = await Slot.bulkWrite(slots.map(s => ({ updateOne: { filter: { provider: s.provider, startAt: s.startAt }, update: { $setOnInsert: s }, upsert: true } })));
  return res.upsertedCount;
}

/** Free 12-month membership (recorded as a ₹0 "complimentary" order) for every user without an active one. */
async function grantMemberships() {
  const plan = await Plan.findOne({ key: 'annual' }).lean() ?? await Plan.findOne({ active: true }).sort({ durationMonths: -1 }).lean();
  if (!plan) throw new Error('No plans found: run `npm run seed` first');
  const now = new Date();
  const covered = await Subscription.distinct('user', { status: 'active', startAt: { $lte: now }, endAt: { $gt: now } });
  const users = await User.find({ _id: { $nin: covered } }).select('_id').lean();
  for (const { _id: user } of users) {
    const endAt = new Date(now); endAt.setMonth(endAt.getMonth() + 12);
    const order = await PaymentOrder.create({ user, status: 'paid', plan: plan._id, planKey: plan.key, durationMonths: 12, amountPaise: 0, originalAmountPaise: plan.amountPaise, currency: 'INR', couponCode: 'DEMO', method: 'complimentary' });
    await Subscription.create({ user, order: order._id, plan: plan._id, planKey: plan.key, startAt: now, endAt, durationMonths: 12, couponCode: 'DEMO', amountPaise: 0, paymentMethod: 'complimentary', status: 'active' });
  }
  return users.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await connectDatabase();
    const lat = process.env.DEMO_LAT ? Number(process.env.DEMO_LAT) : undefined;
    const lng = process.env.DEMO_LNG ? Number(process.env.DEMO_LNG) : undefined;
    console.log(await seedDemo({ lat, lng }));
  } finally { await mongoose.disconnect(); }
}
