import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../src/config/database.js';
import { models, User, Permission, Role, Plan, ProviderType, Specialty, Provider } from '../src/models/index.js';
import { nextPublicId } from '../src/common/counters.js';
import { ensureBusinessCode } from '../src/modules/businesses/businesses.service.js';
export async function seed({ email, password } = {}) {
  const permissions = [
    'users.read',
    'roles.manage',
    'providers.review',
    'offers.manage',
    'catalog.manage',
    'reports.read',
  ];
  for (const key of permissions)
    await Permission.updateOne({ key }, { $setOnInsert: { key, description: key } }, { upsert: true });
  for (const key of ['admin', 'user', 'doctor', 'provider'])
    await Role.updateOne(
      { key },
      { $setOnInsert: { key, system: true, permissions: key === 'admin' ? permissions : [] } },
      { upsert: true },
    );
  // Labels and order are brand decisions, so re-running the seed corrects them; `active` stays admin-controlled.
  const providerTypes = [
    ['doctor', 'Clinic'],
    ['barber', 'Barber'],
    ['salon', 'Salon'],
    ['mobile_service', 'Mobile Service'],
    ['lab', 'Lab'],
  ];
  for (const [index, [key, label]] of providerTypes.entries())
    await ProviderType.updateOne(
      { key },
      { $set: { label, sortOrder: index + 1 }, $setOnInsert: { key, active: true } },
      { upsert: true },
    );
  // Token advice and onboarding documents per type: filled in where missing, so later admin edits are kept.
  for (const [key, { recommendation, requiredDocuments, defaultServices }] of Object.entries(TYPE_CONTENT)) {
    await ProviderType.updateOne({ key, recommendation: { $exists: false } }, { $set: { recommendation } });
    await ProviderType.updateOne({ key, requiredDocuments: { $exists: false } }, { $set: { requiredDocuments } });
    await ProviderType.updateOne({ key, defaultServices: { $exists: false } }, { $set: { defaultServices } });
  }
  const doctorSpecialties = [
    [
      'cardiology',
      'Cardiology',
      [
        'What symptoms would you like to discuss with the cardiologist?',
        'When did these symptoms begin, and how often do they occur?',
        'Do the symptoms change during activity or rest?',
        'Have you previously been diagnosed with any heart or blood pressure condition?',
        'What medicines, allergies, or relevant family history should the doctor know about?',
      ],
    ],
    [
      'dermatology',
      'Dermatology',
      [
        'What skin, hair, or nail concern would you like to discuss?',
        'When did it begin and how has it changed?',
        'Which areas are affected, and is there itching or discomfort?',
        'Have you recently used any new skincare products or medicines?',
        'What treatments, allergies, or previous skin conditions should the doctor know about?',
      ],
    ],
    [
      'general_medicine',
      'General medicine',
      [
        'What symptoms or concern brings you to this appointment?',
        'When did it begin and how has it changed?',
        'How does it affect your normal daily activities?',
        'Have you experienced this before or received treatment for it?',
        'What current medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'pediatrics',
      'Pediatrics',
      [
        'What symptoms or concern does your child have?',
        'When did it begin and how has it changed?',
        'Does your child have a fever, cough, rash, or trouble eating or sleeping?',
        'Has your child had this before or received treatment for it?',
        'What medicines, allergies, vaccinations, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'orthopedics',
      'Orthopedics',
      [
        'Which bone, joint, or muscle is troubling you?',
        'When did the pain or problem begin, and was there an injury?',
        'Does the pain change with movement, rest, or at night?',
        'Have you had this problem before, or any scans, fractures, or surgeries?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'gynecology',
      'Gynecology',
      [
        'What concern would you like to discuss with the gynecologist?',
        'When did it begin and how has it changed?',
        'When was your last menstrual period, and is your cycle regular?',
        'Have you had this before, or any related treatment, scans, or pregnancies?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'dentistry',
      'Dentistry',
      [
        'Which tooth or part of your mouth is troubling you?',
        'When did the problem begin and how has it changed?',
        'Do you have pain, swelling, bleeding gums, or sensitivity to hot or cold?',
        'Have you had dental treatment for this before?',
        'What medicines, allergies, or existing conditions should the dentist know about?',
      ],
    ],
    [
      'ent',
      'ENT',
      [
        'Which ear, nose, or throat concern would you like to discuss?',
        'When did it begin and how has it changed?',
        'Do you have pain, blocked nose, hearing change, dizziness, or trouble swallowing?',
        'Have you had this before or received treatment for it?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'ophthalmology',
      'Ophthalmology',
      [
        'What concern about your eyes or vision would you like to discuss?',
        'When did it begin and how has it changed?',
        'Do you have pain, redness, watering, blurred vision, or sensitivity to light?',
        'Do you wear glasses or lenses, or have you had eye treatment before?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'psychiatry',
      'Psychiatry',
      [
        'What would you like to talk about with the doctor?',
        'When did you first notice this and how has it changed?',
        'How does it affect your sleep, appetite, work, or relationships?',
        'Have you had counselling or treatment for this before?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'neurology',
      'Neurology',
      [
        'What symptoms would you like to discuss with the neurologist?',
        'When did they begin and how often do they occur?',
        'Do you have headaches, dizziness, numbness, weakness, seizures, or memory problems?',
        'Have you had this before, or any scans or neurological diagnosis?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
    [
      'endocrinology',
      'Endocrinology',
      [
        'What concern would you like to discuss (for example diabetes, thyroid, or weight)?',
        'When did it begin and how has it changed?',
        'Have you noticed unusual thirst, tiredness, weight change, or temperature sensitivity?',
        'Do you have recent blood tests or a previous diagnosis?',
        'What medicines, allergies, or family history should the doctor know about?',
      ],
    ],
    [
      'gastroenterology',
      'Gastroenterology',
      [
        'What stomach or digestion symptoms would you like to discuss?',
        'When did they begin and how often do they occur?',
        'Do you have pain, acidity, bloating, vomiting, or changes in your stools?',
        'Have you had this before, or any scans, tests, or treatment?',
        'What medicines, allergies, or existing conditions should the doctor know about?',
      ],
    ],
  ];
  const serviceSpecialties = {
    barber: [
      [
        'haircut',
        'Haircut',
        [
          'What kind of haircut would you like?',
          'How long is your hair now, and how much would you like taken off?',
          'Do you have a reference photo or a preferred style in mind?',
          'Is your scalp sensitive, or do you have any skin condition the barber should know about?',
          'Would you like a wash or any styling products used after the cut?',
        ],
      ],
      [
        'beard_grooming',
        'Beard grooming',
        [
          'Would you like a beard trim, shape-up or a full shave?',
          'How long is your beard now, and what length would you like?',
          'Do you have a preferred beard shape or neckline?',
          'Is your skin sensitive or prone to razor bumps or irritation?',
          'Are you allergic to any oils, balms or aftershave products?',
        ],
      ],
      [
        'hair_colour',
        'Hair colour',
        [
          'What colour or effect would you like (for example full colour, highlights or covering grey)?',
          'Has your hair been coloured, bleached or chemically treated before? When?',
          'Do you have a reference photo of the shade you want?',
          'Have you ever had an allergic reaction to hair dye? (A patch test may be needed.)',
          'Is your scalp sensitive, or do you have any skin condition the stylist should know about?',
        ],
      ],
    ],
    salon: [
      [
        'hair_styling',
        'Hair styling',
        [
          'What styling service would you like (for example a cut, blow-dry, styling or treatment)?',
          'What is your hair type and its current length?',
          'Is this for a special occasion, and do you have a reference look?',
          'Has your hair had any recent colour, smoothening or chemical treatment?',
          'Are you allergic or sensitive to any hair products?',
        ],
      ],
      [
        'skin_care',
        'Skin care',
        [
          'Which skin service would you like (for example a facial, clean-up or treatment)?',
          'How would you describe your skin type (dry, oily, combination or sensitive)?',
          'Do you have any skin concerns you would like the therapist to focus on?',
          'Are you using any skincare products or medicines on your skin right now?',
          'Are you allergic or sensitive to any products or ingredients?',
        ],
      ],
      [
        'nail_care',
        'Nail care',
        [
          'Which nail service would you like (for example a manicure, pedicure, gel or extensions)?',
          'Do you have a colour, design or reference photo in mind?',
          'Do you currently have gel, acrylic or polish that needs removing?',
          'Do you have any nail or skin condition around your nails the technician should know about?',
          'Are you allergic or sensitive to any nail products?',
        ],
      ],
    ],
    mobile_service: [
      [
        'phone_repair',
        'Phone repair',
        [
          'Which phone brand and model needs repair?',
          'What is the problem (for example a cracked screen, battery, charging or a software issue)?',
          'When did the problem start, and did anything happen before it (a drop, water or an update)?',
          'Has the phone been opened or repaired before?',
          'Is your data backed up, and is the phone still under warranty?',
        ],
      ],
      [
        'laptop_repair',
        'Laptop repair',
        [
          'Which laptop brand and model needs repair?',
          'What is the problem (for example it will not start, a screen, keyboard, battery or a software issue)?',
          'When did the problem start, and did anything happen before it (a drop, liquid or an update)?',
          'Has the laptop been opened or repaired before?',
          'Is your data backed up, and is the laptop still under warranty?',
        ],
      ],
      [
        'appliance_repair',
        'Appliance repair',
        [
          'Which appliance needs repair, and what are its brand and model?',
          'What is the problem you have noticed?',
          'When did it start, and does it happen all the time or only sometimes?',
          'Has the appliance been repaired before, and is it still under warranty?',
          'Can it be brought in, or does the technician need to visit your address?',
        ],
      ],
    ],
    lab: [
      [
        'blood_test',
        'Blood test',
        [
          'Which blood test or package do you need?',
          'Do you have a doctor’s prescription or referral for this test?',
          'Have you been asked to fast before the test, and when did you last eat?',
          'Are you taking any medicines, including blood thinners?',
          'Have you ever felt faint or unwell during a blood draw?',
        ],
      ],
      [
        'imaging',
        'Imaging',
        [
          'Which scan do you need (for example an X-ray, ultrasound, CT or MRI)?',
          'Do you have a doctor’s prescription or referral for this scan?',
          'Are you pregnant, or is there any chance you could be?',
          'Do you have any metal implants, a pacemaker or other medical devices?',
          'Do you have any allergies, including to contrast dye?',
        ],
      ],
      [
        'health_checkup',
        'Health check-up',
        [
          'Which health check-up package are you interested in?',
          'Is this a routine check-up, or did a doctor recommend it?',
          'Have you been asked to fast, and when did you last eat?',
          'Do you have any existing conditions or take regular medicines?',
          'Are there any specific health concerns you would like covered?',
        ],
      ],
    ],
  };
  const specialties = [
    ...doctorSpecialties.map(([key, label, items]) => [key, label, 'doctor', items]),
    ...Object.entries(serviceSpecialties).flatMap(([type, list]) =>
      list.map(([key, label, items]) => [key, label, type, items]),
    ),
  ];
  for (const [key, label, providerType, items] of specialties) {
    if (items.length !== 5) throw new Error(`Specialty ${key} needs exactly 5 intake questions`);
    await Specialty.updateOne(
      { key },
      { $setOnInsert: { key, label, providerType, questions: items, active: true } },
      { upsert: true },
    );
  }
  for (const [key, name, amountPaise, durationMonths] of [
    ['monthly', 'Monthly membership', 4900, 1],
    ['quarterly', 'Quarterly membership', 13900, 3],
    ['annual', 'Annual membership', 49900, 12],
  ]) {
    await Plan.updateOne(
      { key },
      { $setOnInsert: { key, name, amountPaise, durationMonths, currency: 'INR', active: true } },
      { upsert: true },
    );
  }
  if (email || password) {
    if (
      !email ||
      !password ||
      password.length < 12 ||
      Buffer.byteLength(password) > 72 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    )
      throw new Error('Supply ADMIN_EMAIL and ADMIN_PASSWORD (12–72 bytes)');
    const normalized = email.toLowerCase();
    const existing = await User.findOne({ email: normalized });
    if (existing && !existing.roles.includes('admin'))
      throw new Error('Refusing to promote an existing non-admin account through seed');
    if (!existing)
      await User.create({
        email: normalized,
        passwordHash: await bcrypt.hash(password, 12),
        name: 'Administrator',
        roles: ['admin'],
        referralCode: randomBytes(6).toString('hex').toUpperCase(),
        myTurnId: await nextPublicId('user', 'MT'),
      });
  }
  // Index creation is an explicit deployment step, including in production.
  await migrateIndexes();
  for (const model of Object.values(models)) await model.createIndexes();
  await backfillPublicIds();
}
// Email became optional (mobile OTP accounts), so the old all-documents unique email index is replaced by a partial one.
// Time slots became a fixed 10 minutes, so older businesses with another slot length are set to 10.
async function migrateIndexes() {
  const existing = await User.collection.indexes().catch(() => []);
  if (existing.some((index) => index.name === 'email_1' && !index.partialFilterExpression))
    await User.collection.dropIndex('email_1');
  await Provider.updateMany({ slotMinutes: { $exists: true, $ne: 10 } }, { $set: { slotMinutes: 10 } });
}
// Shared document rows (key = the documentType a business uploads under).
const PHOTO_ID = {
  key: 'photo_id',
  label: 'Government photo ID (Aadhaar, PAN or Passport)',
  required: true,
  help: "A clear photo of the owner's ID. All four corners should be visible.",
};
const SHOP_PHOTO = {
  key: 'shop_photo',
  label: 'Shop photo',
  required: true,
  help: 'A photo of your shop from the outside, with the name board if you have one.',
};
const shopLicence = (required) => ({
  key: 'shop_licence',
  label: required ? 'Shop & Establishment licence or GST certificate' : 'Shop licence or GST certificate',
  required,
  help: 'Either document is fine. Make sure the business name can be read.',
});
const REACH_EARLY = 'Please reach 10 minutes before your slot';
// Starter menus per type (2026-10-29): added to a new business (POST /businesses/:id/services/defaults) with editable
// prices, so a barber or lab starts with a full list instead of an empty one. `[name, minutes, rupees]`.
const menu = (rows) =>
  rows.map(([name, durationMinutes, rupees]) => ({ name, durationMinutes, pricePaise: rupees * 100 }));
const MENUS = {
  doctor: menu([
    ['Consultation', 10, 300],
    ['Follow-up visit', 10, 200],
  ]),
  lab: menu([
    ['CBC (Complete Blood Count)', 10, 300],
    ['Blood Sugar (Fasting)', 10, 100],
    ['Blood Sugar (PP)', 10, 100],
    ['HbA1c', 10, 500],
    ['Thyroid Profile (T3, T4, TSH)', 10, 500],
    ['Lipid Profile', 10, 600],
    ['Liver Function Test', 10, 700],
    ['Kidney Function Test', 10, 700],
    ['Vitamin D', 10, 1200],
    ['Vitamin B12', 10, 900],
    ['Urine Routine', 10, 150],
    ['Pregnancy Test', 10, 150],
    ['ECG', 15, 300],
    ['X-Ray Chest', 15, 400],
    ['Ultrasound Abdomen', 20, 1200],
    ['Pregnancy Ultrasound', 20, 1500],
  ]),
  salon: menu([
    ['Hair Cut', 30, 300],
    ['Hair Styling', 30, 400],
    ['Hair Wash & Blow Dry', 20, 250],
    ['Hair Color', 60, 1200],
    ['Hair Spa', 45, 800],
    ['Facial', 45, 700],
    ['Clean-up', 30, 400],
    ['Threading', 10, 50],
    ['Waxing (Full Arms)', 20, 300],
    ['Waxing (Full Legs)', 30, 500],
    ['Manicure', 30, 400],
    ['Pedicure', 40, 500],
    ['Bridal Makeup', 120, 5000],
  ]),
  barber: menu([
    ['Hair Cut', 15, 100],
    ['Beard Trim', 10, 50],
    ['Hair + Beard', 25, 150],
    ['Shaving', 15, 60],
    ['Kids Hair Cut', 15, 80],
    ['Hair Wash', 10, 50],
    ['Head Massage', 15, 100],
    ['Hair Color', 45, 400],
    ['Facial', 30, 500],
  ]),
  mobile_service: menu([
    ['Screen Replacement', 60, 1500],
    ['Battery Replacement', 30, 800],
    ['Charging Port Repair', 45, 600],
    ['Software Update / Reset', 30, 300],
    ['Laptop Service', 60, 1000],
  ]),
};
// ProviderType content from the product spec (2026-10-05): the recommendation copied onto tokens and the onboarding list.
export const TYPE_CONTENT = {
  doctor: {
    recommendation: `${REACH_EARLY} and bring all your previous reports and prescriptions.`,
    requiredDocuments: [
      {
        key: 'medical_registration',
        label: 'Medical registration certificate (State Medical Council / NMC)',
        required: true,
        help: 'Your registration certificate with the registration number.',
      },
      {
        key: 'degree_certificate',
        label: 'Degree certificate (MBBS, BDS, MD…)',
        required: true,
        help: 'Your medical degree certificate.',
      },
      PHOTO_ID,
      {
        key: 'clinic_photo',
        label: 'Clinic photo (outside or inside)',
        required: true,
        help: 'A photo of your clinic, with the name board if you have one.',
      },
      {
        key: 'clinic_registration',
        label: 'Clinic registration certificate',
        required: false,
        help: 'Optional. Add it if your clinic is registered.',
      },
    ],
    defaultServices: MENUS.doctor,
  },
  lab: {
    recommendation: `${REACH_EARLY}. Follow any fasting instructions and carry your doctor's prescription.`,
    requiredDocuments: [
      {
        key: 'lab_licence',
        label: 'Lab registration or licence (or NABL certificate)',
        required: true,
        help: 'Your lab registration, licence or NABL certificate.',
      },
      PHOTO_ID,
      {
        key: 'lab_photo',
        label: 'Lab photo',
        required: true,
        help: 'A photo of your lab from the outside, with the name board if you have one.',
      },
    ],
    defaultServices: MENUS.lab,
  },
  salon: {
    recommendation: `${REACH_EARLY} so you don't lose your turn.`,
    requiredDocuments: [shopLicence(true), PHOTO_ID, SHOP_PHOTO],
    defaultServices: MENUS.salon,
  },
  barber: {
    recommendation: `${REACH_EARLY} so you don't lose your turn.`,
    requiredDocuments: [shopLicence(true), PHOTO_ID, SHOP_PHOTO],
    defaultServices: MENUS.barber,
  },
  mobile_service: {
    recommendation: `${REACH_EARLY} and bring your device, charger and bill if you have them.`,
    requiredDocuments: [shopLicence(false), PHOTO_ID, SHOP_PHOTO],
    defaultServices: MENUS.mobile_service,
  },
};
// Public ids for records created before they existed: users "MT…", businesses "BUS…". Existing ids are never changed.
async function backfillPublicIds() {
  for (const user of await User.find({ myTurnId: { $exists: false } })
    .select('_id')
    .lean()) {
    await User.updateOne(
      { _id: user._id, myTurnId: { $exists: false } },
      { $set: { myTurnId: await nextPublicId('user', 'MT') } },
    );
  }
  for (const business of await Provider.find({ businessCode: { $exists: false } })
    .select('_id')
    .lean())
    await ensureBusinessCode(business);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await connectDatabase();
    await seed({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
    console.log('Catalog, roles, plans, and indexes seeded.');
  } finally {
    await mongoose.disconnect();
  }
}
