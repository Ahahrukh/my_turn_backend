import { Appointment, Provider, Slot, Questionnaire, Notification } from '../../models/index.js';
import { requireMembership } from '../billing/billing.service.js';
import { transaction } from '../../config/database.js';
import { ensure } from '../../common/errors.js';
import { pageOf } from '../../common/http.js';
import { requireProviderAccess, withPublicProviders } from '../providers/providers.service.js';
async function notify(appointment, title, message, session) {
  await Notification.create(
    [{ user: appointment.user, type: 'appointment', title, message, resourceId: String(appointment._id) }],
    { session },
  );
}
export async function book(user, input) {
  return transaction(async (session) => {
    const existing = await Appointment.findOne({ user: user._id, idempotencyKey: input.idempotencyKey }).session(
      session,
    );
    if (existing) {
      ensure(
        String(existing.slot) === input.slotId &&
          existing.problem === input.problem &&
          existing.answers.every((a, i) => a.answer === input.answers[i]),
        409,
        'IDEMPOTENCY_MISMATCH',
        'This request key was used with different inputs',
      );
      return existing;
    }
    ensure(user.profileCompleted, 403, 'PROFILE_INCOMPLETE', 'Complete your profile first');
    const now = new Date();
    await requireMembership(user, session);
    const slot = await Slot.findOne({ _id: input.slotId, status: 'available', startAt: { $gt: now } }).session(session);
    ensure(slot, 409, 'SLOT_UNAVAILABLE', 'Slot is no longer available');
    const provider = await Provider.findOneAndUpdate(
      { _id: slot.provider, status: 'approved' },
      { $inc: { scheduleVersion: 1 } },
      { returnDocument: 'after', session },
    );
    ensure(provider, 409, 'PROVIDER_UNAVAILABLE', 'Provider is not accepting appointments');
    const questionnaire = await Questionnaire.findOne({
      _id: input.questionnaireId,
      user: user._id,
      provider: slot.provider,
      expiresAt: { $gt: now },
    }).session(session);
    ensure(questionnaire, 422, 'INVALID_QUESTIONNAIRE', 'Generate a current questionnaire for this provider');
    const claimed = await Slot.updateOne(
      { _id: slot._id, status: 'available' },
      { $set: { status: 'booked' } },
      { session },
    );
    ensure(claimed.modifiedCount === 1, 409, 'SLOT_UNAVAILABLE', 'Slot is no longer available');
    const [appointment] = await Appointment.create(
      [
        {
          user: user._id,
          provider: slot.provider,
          slot: slot._id,
          startAt: slot.startAt,
          endAt: slot.endAt,
          problem: input.problem,
          specialty: questionnaire.specialty,
          answers: questionnaire.questions.map((question, i) => ({ question, answer: input.answers[i] })),
          idempotencyKey: input.idempotencyKey,
        },
      ],
      { session },
    );
    await notify(
      appointment,
      'Appointment booked',
      `Your appointment is booked for ${slot.startAt.toISOString()}.`,
      session,
    );
    await Notification.create(
      [
        {
          user: provider.owner,
          type: 'appointment_booked',
          title: 'New appointment',
          message: `An appointment has been booked for ${slot.startAt.toISOString()}.`,
          resourceId: String(appointment._id),
        },
      ],
      { session },
    );
    return appointment;
  });
}
export async function list(user, query) {
  if (query.providerId) await requireProviderAccess(user, query.providerId, 'appointments.read');
  const page = await pageOf(
    Appointment,
    {
      ...(query.providerId ? { provider: query.providerId } : { user: user._id }),
      ...(query.status ? { status: query.status } : {}),
    },
    query,
    '-answers -problem',
  );
  return { ...page, items: await withPublicProviders(page.items, query) };
}
export async function detail(user, appointmentId, near) {
  const appointment = await Appointment.findById(appointmentId).lean();
  ensure(appointment, 404, 'NOT_FOUND', 'Appointment not found');
  if (String(appointment.user) !== String(user._id))
    await requireProviderAccess(user, appointment.provider, 'appointments.read');
  return (await withPublicProviders([appointment], near))[0];
}
export async function cancel(user, appointmentId, { reason }) {
  return transaction(async (session) => {
    const appointment = await Appointment.findById(appointmentId).session(session);
    ensure(appointment, 404, 'NOT_FOUND', 'Appointment not found');
    const isPatient = String(appointment.user) === String(user._id);
    if (!isPatient) await requireProviderAccess(user, appointment.provider, 'appointments.cancel', session);
    if (appointment.status === 'cancelled') return appointment;
    ensure(
      appointment.status === 'booked' && appointment.startAt > new Date(),
      409,
      'INVALID_STATE',
      'Only future booked appointments can be cancelled',
    );
    await Provider.updateOne({ _id: appointment.provider }, { $inc: { scheduleVersion: 1 } }, { session });
    appointment.status = 'cancelled';
    appointment.cancellationReason = reason;
    appointment.cancelledBy = user._id;
    await appointment.save({ session });
    await Slot.updateOne(
      { _id: appointment.slot, status: 'booked' },
      { $set: { status: isPatient ? 'available' : 'cancelled' } },
      { session },
    );
    await notify(appointment, 'Appointment cancelled', reason, session);
    if (isPatient) {
      const provider = await Provider.findById(appointment.provider).session(session);
      if (provider)
        await Notification.create(
          [
            {
              user: provider.owner,
              type: 'appointment_cancelled',
              title: 'Patient cancelled an appointment',
              message: 'A patient cancelled their appointment. The slot is available again.',
              resourceId: String(appointment._id),
            },
          ],
          { session },
        );
    }
    return appointment;
  });
}
export async function cancelSlot(user, providerId, slotId, { reason }) {
  return transaction(async (session) => {
    await requireProviderAccess(user, providerId, 'slots.manage', session);
    await Provider.updateOne({ _id: providerId }, { $inc: { scheduleVersion: 1 } }, { session });
    const slot = await Slot.findOne({ _id: slotId, provider: providerId }).session(session);
    ensure(slot, 404, 'NOT_FOUND', 'Slot not found');
    if (slot.status === 'cancelled') return slot;
    ensure(slot.startAt > new Date(), 409, 'INVALID_STATE', 'Past slots cannot be cancelled');
    const appointment = await Appointment.findOne({ slot: slotId, status: 'booked' }).session(session);
    if (appointment) {
      await requireProviderAccess(user, providerId, 'appointments.cancel', session);
      appointment.status = 'cancelled';
      appointment.cancellationReason = reason;
      appointment.cancelledBy = user._id;
      await appointment.save({ session });
      await notify(appointment, 'Appointment cancelled by clinic', reason, session);
    }
    slot.status = 'cancelled';
    await slot.save({ session });
    return slot;
  });
}
export async function complete(user, appointmentId, { status }) {
  return transaction(async (session) => {
    const appointment = await Appointment.findById(appointmentId).session(session);
    ensure(appointment, 404, 'NOT_FOUND', 'Appointment not found');
    await requireProviderAccess(user, appointment.provider, 'appointments.complete', session);
    ensure(
      appointment.status === 'booked' && appointment.endAt <= new Date(),
      409,
      'INVALID_STATE',
      'Only ended booked appointments can be completed',
    );
    appointment.status = status;
    await appointment.save({ session });
    return appointment;
  });
}
