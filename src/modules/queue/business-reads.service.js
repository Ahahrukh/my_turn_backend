// The business's read-only screens (owner or staff with queue.manage or appointments.read): token lists, customers
// and analytics.
import { Token, User } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { toObjectId } from '../../common/ids.js';
import { addDays } from '../../common/time.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { timezoneOf } from '../businesses/hours.js';
import { WAITING_STATUSES, todayOf } from './queue.logic.js';
import { READ } from './queue.shared.js';
import { queueStats, views } from './queue.views.js';

/** GET /businesses/:id/tokens: one day (default today), a `from`–`to` range, or a token code across every day. */
export async function listForBusiness(user, businessId, { day, from, to, status, code, professional, page, limit }) {
  const business = await requireProviderAccess(user, businessId, READ);
  const today = todayOf(business);
  // A token code search looks across every day unless a day or range is given.
  const dayFilter =
    from || to ? { $gte: from ?? '0000-01-01', $lte: to ?? '9999-12-31' } : (day ?? (code ? undefined : today));
  const filter = {
    business: business._id,
    ...(dayFilter ? { serviceDay: dayFilter } : {}),
    ...(status?.length ? { status: { $in: status } } : {}),
    ...(code ? { tokenCode: code } : {}),
    ...(professional ? { professional } : {}),
  };
  const [items, total] = await Promise.all([
    Token.find(filter)
      .sort({ serviceDay: code ? -1 : 1, slotStart: 1, tokenNumber: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Token.countDocuments(filter),
  ]);
  return {
    items: await views(items, { forBusiness: true }),
    total,
    page,
    limit,
    day: typeof dayFilter === 'string' ? dayFilter : null,
    queue: await queueStats(business),
  };
}
/** One row per customer (registered users by account, walk-ins by name), most visits first. */
export async function customers(user, businessId, { page, limit }) {
  const business = await requireProviderAccess(user, businessId, READ);
  const [result] = await Token.aggregate([
    { $match: { business: toObjectId(business._id), status: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: {
          $ifNull: [
            { $toString: '$user' },
            { $concat: ['walk-in:', { $toLower: { $ifNull: ['$customerName', ''] } }] },
          ],
        },
        user: { $first: '$user' },
        customerName: { $last: '$customerName' },
        customerPhone: { $last: '$customerPhone' },
        visitCount: { $sum: 1 },
        completedCount: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        lastServiceDay: { $max: '$serviceDay' },
        lastVisitAt: { $max: '$createdAt' },
      },
    },
    { $sort: { visitCount: -1, lastVisitAt: -1 } },
    { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }], count: [{ $count: 'total' }] } },
  ]);
  const people = new Map(
    (
      await User.find({ _id: { $in: result.items.map((r) => r.user).filter(Boolean) } })
        .select('name mobile myTurnId')
        .lean()
    ).map((u) => [String(u._id), u]),
  );
  return {
    items: result.items.map(({ _id, user: id, ...row }) => ({
      key: _id,
      isWalkIn: !id,
      customer: id ? (people.get(String(id)) ?? null) : null,
      ...row,
    })),
    total: result.count[0]?.total ?? 0,
    page,
    limit,
  };
}
const minutesAvg = (end, start) => ({
  $avg: {
    $cond: [{ $and: [`$${end}`, `$${start}`] }, { $divide: [{ $subtract: [`$${end}`, `$${start}`] }, 60000] }, null],
  },
});
/** GET /businesses/:id/analytics: counts for today and a day range (default the last 7 days), averages, busiest hours. */
export async function analytics(user, businessId, query) {
  const business = await requireProviderAccess(user, businessId, READ);
  const today = todayOf(business);
  const to = query.to ?? today,
    from = query.from ?? addDays(to, -6);
  ensure(
    from <= to && Date.parse(to) - Date.parse(from) <= 92 * 86400000,
    422,
    'INVALID_RANGE',
    'The range must be positive and at most 93 days',
  );
  const counts = { $sum: 1 };
  const statusCounts = [{ $group: { _id: '$status', count: counts } }];
  const [result] = await Token.aggregate([
    { $match: { business: toObjectId(business._id) } },
    {
      $facet: {
        allTime: [{ $count: 'issued' }],
        range: [{ $match: { serviceDay: { $gte: from, $lte: to } } }, ...statusCounts],
        today: [{ $match: { serviceDay: today } }, ...statusCounts],
        daily: [
          { $match: { serviceDay: { $gte: from, $lte: to } } },
          {
            $group: {
              _id: '$serviceDay',
              issued: counts,
              completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
            },
          },
        ],
        hours: [
          { $match: { serviceDay: { $gte: from, $lte: to } } },
          { $group: { _id: { $hour: { date: '$createdAt', timezone: timezoneOf(business) } }, tokens: counts } },
          { $sort: { tokens: -1, _id: 1 } },
          { $limit: 5 },
        ],
        times: [
          { $match: { serviceDay: { $gte: from, $lte: to } } },
          {
            $group: {
              _id: null,
              wait: {
                $avg: {
                  $cond: [
                    { $and: [{ $eq: ['$type', 'queue'] }, '$calledAt'] },
                    { $divide: [{ $subtract: ['$calledAt', '$createdAt'] }, 60000] },
                    null,
                  ],
                },
              },
              service: minutesAvg('completedAt', 'calledAt'),
            },
          },
        ],
      },
    },
  ]);
  const summary = (rows) => {
    const by = Object.fromEntries(rows.map((r) => [r._id, r.count]));
    return {
      issued: rows.reduce((sum, r) => sum + r.count, 0),
      waiting: WAITING_STATUSES.reduce((sum, s) => sum + (by[s] ?? 0), 0),
      pending: by.pending ?? 0,
      serving: by.called ?? 0,
      completed: by.completed ?? 0,
      skipped: by.skipped ?? 0,
      noShow: by.no_show ?? 0,
      cancelled: by.cancelled ?? 0,
    };
  };
  const daily = new Map(result.daily.map((r) => [r._id, r]));
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1))
    days.push({ day: d, issued: daily.get(d)?.issued ?? 0, completed: daily.get(d)?.completed ?? 0 });
  const round = (value) => (value == null ? null : Math.round(value * 10) / 10);
  return {
    from,
    to,
    today: { day: today, ...summary(result.today) },
    totals: summary(result.range),
    allTimeIssued: result.allTime[0]?.issued ?? 0,
    daily: days,
    avgWaitMinutes: round(result.times[0]?.wait),
    avgServiceMinutes: round(result.times[0]?.service),
    configuredAvgServiceMinutes: business.avgServiceMinutes || 15,
    busiestHours: result.hours.map((r) => ({ hour: r._id, tokens: r.tokens })),
  };
}
