import { randomUUID } from 'node:crypto';
import { Chat } from '../../models/index.js';
import { ensure, ApiError } from '../../common/errors.js';
import { pageOf } from '../../common/http.js';
export const create = (user, input) => Chat.create({ user: user._id, title: input.title, consentAt: new Date() });
export const list = (user, query) => pageOf(Chat, { user: user._id }, query, '-turns');
export async function detail(user, chatId) {
  const chat = await Chat.findOne({ _id: chatId, user: user._id }).lean();
  ensure(chat, 404, 'NOT_FOUND', 'Chat not found');
  return chat;
}
export async function remove(user, chatId) {
  const result = await Chat.deleteOne({ _id: chatId, user: user._id });
  ensure(result.deletedCount, 404, 'NOT_FOUND', 'Chat not found');
  return { deleted: true };
}
export async function send(user, chatId, input, ai) {
  const chat = await detail(user, chatId);
  const cached = chat.turns.find((t) => t.requestId === input.requestId);
  if (cached) {
    ensure(
      cached.message === input.message,
      409,
      'IDEMPOTENCY_MISMATCH',
      'Request ID already used for another message',
    );
    return cached;
  }
  ensure(chat.turns.length < 100, 409, 'CHAT_FULL', 'Start a new chat after 100 exchanges');
  const lease = randomUUID();
  const locked = await Chat.findOneAndUpdate(
    {
      _id: chatId,
      user: user._id,
      'turns.requestId': { $ne: input.requestId },
      'turns.99': { $exists: false },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: new Date() } }],
    },
    { $set: { lease, leaseUntil: new Date(Date.now() + 60000) } },
    { returnDocument: 'after' },
  );
  ensure(locked, 409, 'CHAT_BUSY', 'A message is being processed; retry shortly with the same request ID');
  try {
    const history = locked.turns.slice(-10).flatMap((turn) => [
      { role: 'user', content: turn.message },
      { role: 'assistant', content: turn.reply },
    ]);
    history.push({ role: 'user', content: input.message });
    let reply;
    try {
      reply = await ai.chat(history);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, 'AI_UNAVAILABLE', 'AI help is temporarily unavailable. Retry with the same request ID.');
    }
    ensure(
      typeof reply === 'string' && reply.trim() && reply.length <= 12000,
      503,
      'AI_UNAVAILABLE',
      'AI returned no usable reply; please retry',
    );
    const turn = { requestId: input.requestId, message: input.message, reply, createdAt: new Date() };
    const saved = await Chat.updateOne(
      { _id: chatId, user: user._id, lease },
      { $push: { turns: turn }, $unset: { lease: '', leaseUntil: '' } },
    );
    ensure(saved.modifiedCount === 1, 409, 'CHAT_CHANGED', 'Chat was deleted or processing lease expired');
    return turn;
  } finally {
    await Chat.updateOne({ _id: chatId, lease }, { $unset: { lease: '', leaseUntil: '' } });
  }
}
