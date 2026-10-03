// Demo data for local testing: approved doctors around a point, with bookable slots.
// Safe to re-run: doctors are matched by email, and slots only fill gaps.
//   npm run seed:demo                     -> around Bengaluru (12.9220, 77.6487)
//   DEMO_LAT=28.61 DEMO_LNG=77.21 npm run seed:demo   -> around any other point
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../src/config/database.js';
import { User, Provider, Slot } from '../src/models/index.js';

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

const KM_PER_DEG_LAT = 111.32;
const emailFor = name => `${name.toLowerCase().replace(/^dr\.?\s*/, '').replace(/[^a-z]+/g, '.')}@demo.myturn.test`;

export async function seedDemo({ lat = 12.922, lng = 77.6487 } = {}) {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 12);
  const kmPerDegLng = KM_PER_DEG_LAT * Math.cos(lat * Math.PI / 180);
  const day = 24 * 3600000;
  const startOfTodayUtc = new Date(Math.floor(Date.now() / day) * day);
  let slotCount = 0;
  for (const [name, specialty, experienceYears, fee, bio, north, east, street] of DOCTORS) {
    const email = emailFor(name);
    const owner = await User.findOneAndUpdate(
      { email },
      { $setOnInsert: { email, passwordHash, roles: ['doctor'], name, referralCode: randomBytes(6).toString('hex').toUpperCase(), profileCompleted: true } },
      { upsert: true, returnDocument: 'after' },
    );
    const coordinates = [Number((lng + east / kmPerDegLng).toFixed(6)), Number((lat + north / KM_PER_DEG_LAT).toFixed(6))];
    const provider = await Provider.findOneAndUpdate(
      { owner: owner._id },
      {
        $set: { status: 'approved', location: { type: 'Point', coordinates } },
        $setOnInsert: {
          owner: owner._id, type: 'doctor', name, specialties: [specialty], bio, experienceYears,
          consultationFeePaise: fee * 100, timezone: 'Asia/Kolkata', clinicPhotoUrls: [],
          address: { line1: street, city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    // Next 7 days, 10:00–13:00 and 16:00–19:00 IST in 30-minute slots (IST = UTC+5:30).
    const slots = [];
    for (let d = 0; d < 7; d++) {
      for (const [h0, h1] of [[10, 13], [16, 19]]) {
        for (let m = h0 * 60; m < h1 * 60; m += 30) {
          const startAt = new Date(startOfTodayUtc.getTime() + d * day + (m - 330) * 60000);
          if (startAt > new Date()) slots.push({ provider: provider._id, startAt, endAt: new Date(startAt.getTime() + 30 * 60000), status: 'available' });
        }
      }
    }
    const res = await Slot.bulkWrite(slots.map(s => ({ updateOne: { filter: { provider: s.provider, startAt: s.startAt }, update: { $setOnInsert: s }, upsert: true } })));
    slotCount += res.upsertedCount;
  }
  return { doctors: DOCTORS.length, slotsAdded: slotCount, around: [lat, lng] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await connectDatabase();
    const lat = process.env.DEMO_LAT ? Number(process.env.DEMO_LAT) : undefined;
    const lng = process.env.DEMO_LNG ? Number(process.env.DEMO_LNG) : undefined;
    console.log(await seedDemo({ lat, lng }));
  } finally { await mongoose.disconnect(); }
}
