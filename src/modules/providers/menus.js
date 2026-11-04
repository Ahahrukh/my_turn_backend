// Starter menus per business type (2026-10-29): added to a new business (POST /businesses/:id/services/defaults)
// with editable prices, so a barber or lab starts with a full list instead of an empty one. `[name, minutes, rupees]`.
// `menuFor(type)` is what the catalog and the defaults endpoint use: the ProviderType's saved `defaultServices`, else
// this list, so the menus work before `npm run seed` has stored them.
const menu = (rows) =>
  rows.map(([name, durationMinutes, rupees, extra]) => ({
    name,
    durationMinutes,
    pricePaise: rupees * 100,
    ...(extra ?? {}),
  }));
export const MENUS = {
  doctor: menu([
    ['Consultation', 10, 300],
    // follow-up only: the doctor sets it after a visit; the patient's next booking in the window becomes this
    ['Follow-up visit', 10, 200, { isFollowUp: true }],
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

/** The starter menu of a ProviderType record (its saved `defaultServices`, else the built-in list for its key). */
export const menuFor = (type) => type?.defaultServices ?? MENUS[type?.key] ?? [];
