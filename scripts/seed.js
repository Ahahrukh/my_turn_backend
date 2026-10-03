import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../src/config/database.js';
import { models, User, Permission, Role, Plan, ProviderType, Specialty } from '../src/models/index.js';
export async function seed({ email, password } = {}) {
  const permissions = ['users.read', 'roles.manage', 'providers.review', 'offers.manage', 'catalog.manage', 'reports.read'];
  for (const key of permissions) await Permission.updateOne({ key }, { $setOnInsert: { key, description: key } }, { upsert: true });
  for (const key of ['admin', 'user', 'doctor', 'provider']) await Role.updateOne({ key }, { $setOnInsert: { key, system: true, permissions: key === 'admin' ? permissions : [] } }, { upsert: true });
  await ProviderType.updateOne({ key: 'doctor' }, { $setOnInsert: { key: 'doctor', label: 'Doctor', active: true } }, { upsert: true });
  const specialties = [
    ['cardiology', 'Cardiology', ['What symptoms would you like to discuss with the cardiologist?', 'When did these symptoms begin, and how often do they occur?', 'Do the symptoms change during activity or rest?', 'Have you previously been diagnosed with any heart or blood pressure condition?', 'What medicines, allergies, or relevant family history should the doctor know about?']],
    ['dermatology', 'Dermatology', ['What skin, hair, or nail concern would you like to discuss?', 'When did it begin and how has it changed?', 'Which areas are affected, and is there itching or discomfort?', 'Have you recently used any new skincare products or medicines?', 'What treatments, allergies, or previous skin conditions should the doctor know about?']],
    ['general_medicine', 'General medicine', ['What symptoms or concern brings you to this appointment?', 'When did it begin and how has it changed?', 'How does it affect your normal daily activities?', 'Have you experienced this before or received treatment for it?', 'What current medicines, allergies, or existing conditions should the doctor know about?']],
    ['pediatrics', 'Pediatrics', ['What symptoms or concern does your child have?', 'When did it begin and how has it changed?', 'Does your child have a fever, cough, rash, or trouble eating or sleeping?', 'Has your child had this before or received treatment for it?', 'What medicines, allergies, vaccinations, or existing conditions should the doctor know about?']],
    ['orthopedics', 'Orthopedics', ['Which bone, joint, or muscle is troubling you?', 'When did the pain or problem begin, and was there an injury?', 'Does the pain change with movement, rest, or at night?', 'Have you had this problem before, or any scans, fractures, or surgeries?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['gynecology', 'Gynecology', ['What concern would you like to discuss with the gynecologist?', 'When did it begin and how has it changed?', 'When was your last menstrual period, and is your cycle regular?', 'Have you had this before, or any related treatment, scans, or pregnancies?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['dentistry', 'Dentistry', ['Which tooth or part of your mouth is troubling you?', 'When did the problem begin and how has it changed?', 'Do you have pain, swelling, bleeding gums, or sensitivity to hot or cold?', 'Have you had dental treatment for this before?', 'What medicines, allergies, or existing conditions should the dentist know about?']],
    ['ent', 'ENT', ['Which ear, nose, or throat concern would you like to discuss?', 'When did it begin and how has it changed?', 'Do you have pain, blocked nose, hearing change, dizziness, or trouble swallowing?', 'Have you had this before or received treatment for it?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['ophthalmology', 'Ophthalmology', ['What concern about your eyes or vision would you like to discuss?', 'When did it begin and how has it changed?', 'Do you have pain, redness, watering, blurred vision, or sensitivity to light?', 'Do you wear glasses or lenses, or have you had eye treatment before?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['psychiatry', 'Psychiatry', ['What would you like to talk about with the doctor?', 'When did you first notice this and how has it changed?', 'How does it affect your sleep, appetite, work, or relationships?', 'Have you had counselling or treatment for this before?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['neurology', 'Neurology', ['What symptoms would you like to discuss with the neurologist?', 'When did they begin and how often do they occur?', 'Do you have headaches, dizziness, numbness, weakness, seizures, or memory problems?', 'Have you had this before, or any scans or neurological diagnosis?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
    ['endocrinology', 'Endocrinology', ['What concern would you like to discuss (for example diabetes, thyroid, or weight)?', 'When did it begin and how has it changed?', 'Have you noticed unusual thirst, tiredness, weight change, or temperature sensitivity?', 'Do you have recent blood tests or a previous diagnosis?', 'What medicines, allergies, or family history should the doctor know about?']],
    ['gastroenterology', 'Gastroenterology', ['What stomach or digestion symptoms would you like to discuss?', 'When did they begin and how often do they occur?', 'Do you have pain, acidity, bloating, vomiting, or changes in your stools?', 'Have you had this before, or any scans, tests, or treatment?', 'What medicines, allergies, or existing conditions should the doctor know about?']],
  ];
  for (const [key, label, items] of specialties) await Specialty.updateOne({ key }, { $setOnInsert: { key, label, providerType: 'doctor', questions: items, active: true } }, { upsert: true });
  for (const [key, name, amountPaise, durationMonths] of [['monthly', 'Monthly membership', 4900, 1], ['quarterly', 'Quarterly membership', 13900, 3], ['annual', 'Annual membership', 49900, 12]]) {
    await Plan.updateOne({ key }, { $setOnInsert: { key, name, amountPaise, durationMonths, currency: 'INR', active: true } }, { upsert: true });
  }
  if (email || password) {
    if (!email || !password || password.length < 12 || Buffer.byteLength(password) > 72 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Supply ADMIN_EMAIL and ADMIN_PASSWORD (12–72 bytes)');
    const normalized = email.toLowerCase();
    const existing = await User.findOne({ email: normalized });
    if (existing && !existing.roles.includes('admin')) throw new Error('Refusing to promote an existing non-admin account through seed');
    if (!existing) await User.create({ email: normalized, passwordHash: await bcrypt.hash(password, 12), name: 'Administrator', roles: ['admin'], referralCode: randomBytes(6).toString('hex').toUpperCase() });
  }
  // Index creation is an explicit deployment step, including in production.
  for (const model of Object.values(models)) await model.createIndexes();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await connectDatabase(); await seed({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }); console.log('Catalog, roles, plans, and indexes seeded.'); }
  finally { await mongoose.disconnect(); }
}
