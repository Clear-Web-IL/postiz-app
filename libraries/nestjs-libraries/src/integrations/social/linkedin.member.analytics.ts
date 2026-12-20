import type { AnalyticsData } from './social.integrations.interface';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { EncryptionService } from '@gitroom/nestjs-libraries/services/encryption.service';
import dayjs from 'dayjs';

const metrics = {
  IMPRESSION: 'Impressions',
  MEMBERS_REACHED: 'Members reached',
  REACTION: 'Reactions',
  COMMENT: 'Comments',
  RESHARE: 'Reposts',
  POST_SAVE: 'Saves',
};

export const memberKey = (org: string, integration: string) =>
  `linkedin:member-stats:${org}:${integration}`;

export function memberEntity(postId: string) {
  const match = /^urn:li:(share|ugcPost):[0-9]+$/.exec(postId);
  if (!match) return null;
  return `(${match[1] === 'share' ? 'share' : 'ugc'}:${encodeURIComponent(postId)})`;
}

const restDate = (d: dayjs.Dayjs) =>
  `(day:${d.date()},month:${d.month() + 1},year:${d.year()})`;

// Single-post impressions and unique reach can't be requested as daily data.
// LinkedIn's start is inclusive and end exclusive.
export async function loadMemberTotals(
  token: string, postId: string, days: number, version: string
): Promise<AnalyticsData[]> {
  const entity = memberEntity(postId);
  if (!entity) return [];
  const end = dayjs().add(1, 'day').startOf('day');
  const start = end.subtract(Number.isInteger(days) && days > 0 && days <= 365 ? days : 7, 'day');
  const dateRange = `(start:${restDate(start)},end:${restDate(end)})`;
  const results = await Promise.all(Object.entries(metrics).map(async ([type, label]) => {
    const url = 'https://api.linkedin.com/rest/memberCreatorPostAnalytics' +
      `?q=entity&entity=${entity}&queryType=${type}&aggregation=TOTAL&dateRange=${dateRange}`;
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          'LinkedIn-Version': version,
          'X-Restli-Protocol-Version': '2.0.0',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) return { status: response.status };
      const { elements } = await response.json();
      const count = elements?.[0]?.count;
      if (!Number.isSafeInteger(count) || count < 0) return { status: 204 };
      const metric: AnalyticsData = {
        label, notDaily: true, percentageChange: 0,
        data: [{ date: end.subtract(1, 'day').format('YYYY-MM-DD'), total: String(count) }],
      };
      return { status: 200, metric };
    } catch {
      return { status: 503 };
    }
  }));
  const available = results.flatMap(r => r.metric ? [r.metric] : []);
  if (!available.length) {
    // Never ask Postiz to refresh or disconnect the unrelated publishing token.
    const status = results.every(r => r.status === 401) ? 401 : results[0].status;
    throw new MemberStatsError(status);
  }
  return available;
}

export class MemberStatsError extends Error {
  constructor(readonly status: number) {
    super(`LinkedIn member statistics unavailable (${status})`);
  }
}

let encryption: EncryptionService;
export async function memberStats(
  key: string, postId: string, days: number, version: string
) {
  const grant = await ioRedis.get(key);
  if (!grant) throw new MemberStatsError(401);
  encryption ??= new EncryptionService();
  try {
    return await loadMemberTotals(await encryption.decrypt(grant), postId, days, version);
  } catch (e) {
    if (e instanceof MemberStatsError && e.status === 401) {
      // A concurrent reauthorization may already have replaced this grant.
      await ioRedis.eval(
        'if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) end return 0',
        1, key, grant
      );
    }
    throw e;
  }
}
