import path from 'node:path';
import { scrapeAll, type RunnerDeps, type SourceResult } from './runner.ts';

export function needsInteractiveRecovery(result: SourceResult, provider: string): boolean {
  if (result.ok) return false;
  if (result.needsUserVerification) return true;
  // Mizrahi sometimes reports an expired session as UNKNOWN_ERROR instead of
  // identifying the login page. The persistent profile can be refreshed by a
  // user in the visible browser, then the same source can be scraped again.
  return provider === 'mizrahi' && /Login failed with UNKNOWN_ERROR/i.test(result.error ?? '');
}

/** Prompt for a visible sign-in only when the scraper identifies a verification
 * page or Mizrahi's known expired-session error, then retry that source once. */
export async function scrapeWithInteractiveRecovery(deps: RunnerDeps): Promise<SourceResult[]> {
  const results = await scrapeAll(deps);
  const candidate = results.find((result) => {
    const source = [...deps.config.banks, ...deps.config.cards].find((item) => item.id === result.sourceId);
    return !!source && needsInteractiveRecovery(result, source.provider);
  });
  if (!candidate || !deps.provider.interactiveLogin || deps.shouldCancel?.()) return results;

  const source = [...deps.config.banks, ...deps.config.cards].find((item) => item.id === candidate.sourceId)!;
  deps.log(`[${source.id}] ההתחברות דורשת רענון – פותח חלון כניסה בפרופיל הקבוע`);
  try {
    await deps.provider.interactiveLogin({
      provider: source.provider,
      profileDir: path.join(deps.dataDir, 'browser-profiles', source.id),
      url: candidate.failureUrl,
      onOpen: () => deps.progress?.({
        sourceId: source.id,
        label: source.label,
        state: 'running',
        message: 'נדרש אימות או חידוש התחברות. השלם את הכניסה בחלון שנפתח; CashWatch ינסה שוב לאחר סגירתו.',
      }),
    });
  } catch (error) {
    deps.log(`[${source.id}] הכניסה הידנית לא הושלמה: ${error instanceof Error ? error.message : String(error)}`);
    return results;
  }
  if (deps.shouldCancel?.()) return results;

  const retried = await scrapeAll({
    ...deps,
    only: [source.id],
    attempts: 1,
    force: true,
    ignoreGap: true,
    retryOnlyConflicts: false,
  });
  const retry = retried[0];
  if (retry?.ok) deps.log(`[${source.id}] הצליח לאחר חידוש ההתחברות`);
  else if (retry) deps.log(`[${source.id}] עדיין נכשל לאחר חידוש ההתחברות: ${retry.error ?? 'שגיאה לא ידועה'}`);
  return results.map((result) => result.sourceId === source.id && retry ? retry : result);
}
