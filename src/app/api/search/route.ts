/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie } from '@/lib/auth';
import { isCloudflareEnvironment } from '@/lib/bangumi.server';
import { getAvailableApiSites, getCacheTime, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { hasFeaturePermission } from '@/lib/permissions';
import {
  executeSavedSourceScript,
  listEnabledSourceScripts,
  normalizeScriptSearchResults,
  normalizeScriptSources,
} from '@/lib/source-script';
import {
  resolveTVBoxBridgeSites,
  runTVBoxBridgeSearch,
} from '@/lib/tvbox-bridge.server';
import { yellowWords } from '@/lib/yellow';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const authInfo = getAuthInfoFromCookie(request);
  if (!authInfo || !authInfo.username) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const query = searchParams.get('q');
  const specialOnly = searchParams.get('special') === '1';
  const privateOnly = searchParams.get('privateOnly') === '1';

  if (!query) {
    const cacheTime = await getCacheTime();
    return NextResponse.json(
      { results: [] },
      {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
        },
      }
    );
  }

  const config = await getConfig();
  const apiSites = privateOnly
    ? []
    : await getAvailableApiSites(authInfo.username, specialOnly);
  const hasOpenListPermission = await hasFeaturePermission(
    authInfo.username,
    'private_library'
  );
  // 特殊源入口（/under）只搜影视源：私人影库不参与搜索。
  // 否则 0 个特殊源时也会去搜私人影库，既串味又要白等 20s 超时。
  const canAccessOpenList = hasOpenListPermission && !specialOnly;

  // 权重也要覆盖 TVBox 桥接源，否则排序时会统一落到 0。
  const weightMap = new Map<string, number>();
  config.SourceConfig.forEach((source) => {
    weightMap.set(source.key, source.weight ?? 0);
  });
  config.TVBoxBridgeConfig?.Sites?.forEach((source) => {
    weightMap.set(`tvbox:${source.key}`, source.weight ?? 0);
  });

  // 检查是否配置了 OpenList
  const hasOpenList = !!(
    canAccessOpenList &&
    config.OpenListConfig?.Enabled &&
    config.OpenListConfig?.URL &&
    config.OpenListConfig?.Username &&
    config.OpenListConfig?.Password
  );

  const scriptSummaries = privateOnly ? [] : await listEnabledSourceScripts();

  // TVBox 桥接源：桥接一次聚合请求跑完全部站点，这里只做收集。
  // 桥接不可达时静默降级为空结果。
  const bridgeSites = privateOnly
    ? []
    : await resolveTVBoxBridgeSites(authInfo.username, specialOnly).catch(
        (error) => {
          console.warn('[Search] 获取 TVBox 桥接站点失败:', error);
          return [];
        }
      );

  // Cloudflare 免费 Worker 每轮最多 50 个子请求。解析桥接站点已用 1 个，
  // 聚合搜索还需 1 个；先按权重截断普通源，避免搜索启动后才释放名额。
  if (isCloudflareEnvironment() && bridgeSites.length > 0) {
    const apiBudget = Math.max(
      0,
      50 - 2 - scriptSummaries.length - (hasOpenList ? 1 : 0)
    );
    if (apiSites.length > apiBudget) {
      apiSites.sort(
        (a, b) => (weightMap.get(b.key) ?? 0) - (weightMap.get(a.key) ?? 0)
      );
      apiSites.splice(apiBudget);
    }
  }

  // 搜索 OpenList（如果配置了）- 异步带超时
  const openlistPromise = hasOpenList
    ? Promise.race([
        (async () => {
          try {
            const { getCachedMetaInfo, setCachedMetaInfo } = await import(
              '@/lib/openlist-cache'
            );
            const { getTMDBImageUrl } = await import('@/lib/tmdb.search');
            const { db } = await import('@/lib/db');

            let metaInfo = getCachedMetaInfo();

            if (!metaInfo) {
              const metainfoJson = await db.getGlobalValue('video.metainfo');
              if (metainfoJson) {
                metaInfo = JSON.parse(metainfoJson);
                if (metaInfo) {
                  setCachedMetaInfo(metaInfo);
                }
              }
            }

            if (metaInfo && metaInfo.folders) {
              return Object.entries(metaInfo.folders)
                .filter(([folderName, info]: [string, any]) => {
                  const matchFolder = folderName
                    .toLowerCase()
                    .includes(query.toLowerCase());
                  const matchTitle = info.title
                    .toLowerCase()
                    .includes(query.toLowerCase());
                  return matchFolder || matchTitle;
                })
                .map(([folderName, info]: [string, any]) => ({
                  id: folderName,
                  source: 'openlist',
                  source_name: '私人影库',
                  weight: weightMap.get('openlist') ?? 0,
                  title: info.title,
                  poster: getTMDBImageUrl(info.poster_path),
                  episodes: [],
                  episodes_titles: [],
                  year: info.release_date.split('-')[0] || '',
                  desc: info.overview,
                  type_name: info.media_type === 'movie' ? '电影' : '电视剧',
                  douban_id: 0,
                }));
            }
            return [];
          } catch (error) {
            console.error('[Search] 搜索 OpenList 失败:', error);
            return [];
          }
        })(),
        new Promise<any[]>((_, reject) =>
          setTimeout(() => reject(new Error('OpenList timeout')), 20000)
        ),
      ]).catch((error) => {
        console.error('[Search] 搜索 OpenList 超时:', error);
        return [];
      })
    : Promise.resolve([]);

  const scriptPromises = scriptSummaries.map((script) =>
    Promise.race([
      (async () => {
        try {
          const sourcesExecution = await executeSavedSourceScript({
            key: script.key,
            hook: 'getSources',
            payload: {},
          });
          const sources = normalizeScriptSources(sourcesExecution.result);

          const searchResults = await Promise.all(
            sources.map(async (source) => {
              const execution = await executeSavedSourceScript({
                key: script.key,
                hook: 'search',
                payload: {
                  keyword: query,
                  page: 1,
                  sourceId: source.id,
                },
              });

              return normalizeScriptSearchResults({
                scriptKey: script.key,
                scriptName: script.name,
                sourceId: source.id,
                sourceName: source.name,
                result: execution.result,
              });
            })
          );

          return searchResults.flat();
        } catch (error) {
          console.error(`[Search] 搜索脚本 ${script.name} 失败:`, error);
          return [];
        }
      })(),
      new Promise<any[]>((_, reject) =>
        setTimeout(() => reject(new Error(`${script.name} timeout`)), 20000)
      ),
    ]).catch((error) => {
      console.error(`[Search] 搜索脚本 ${script.name} 超时:`, error);
      return [];
    })
  );

  const bridgePromise: Promise<any[]> =
    bridgeSites.length > 0
      ? (async () => {
          const collected: any[] = [];
          await runTVBoxBridgeSearch({
            sites: bridgeSites,
            keyword: query,
            onSource: ({ results }) => {
              collected.push(...results);
            },
          });
          return collected;
        })()
      : Promise.resolve([]);

  try {
    // 普通搜索没有流式接口的“先返回、再释放子请求”时序优势。
    // 桥接聚合必须先占住唯一预留名额，避免普通源先跑满 50 个子请求。
    const tvboxResults = await bridgePromise;

    // 添加超时控制和错误处理，避免慢接口拖累整体响应
    const searchPromises = apiSites.map((site) =>
      Promise.race([
        searchFromApi(site, query),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`${site.name} timeout`)), 20000)
        ),
      ]).catch((err) => {
        console.warn(`搜索失败 ${site.name}:`, err.message);
        return []; // 返回空数组而不是抛出错误
      })
    );

    const allResults = await Promise.all([
      openlistPromise,
      ...searchPromises,
      ...scriptPromises,
      Promise.resolve(tvboxResults),
    ]);

    // 分离结果：第一个是 openlist，后面依次是 api / 脚本 / tvbox 结果
    // 添加安全检查，确保即使某个结果处理出错也不影响其他结果
    const openlistResults = Array.isArray(allResults[0]) ? allResults[0] : [];
    const apiResults = allResults.slice(1, 1 + searchPromises.length);
    const scriptStart = 1 + searchPromises.length;
    const scriptResults = allResults.slice(
      scriptStart,
      scriptStart + scriptPromises.length
    );
    const bridgeResults = allResults.slice(scriptStart + scriptPromises.length);

    const apiResultsFlat = apiResults.filter(Array.isArray).flat();
    const scriptResultsFlat = scriptResults.filter(Array.isArray).flat();
    const bridgeResultsFlat = bridgeResults.filter(Array.isArray).flat();

    let flattenedResults = [
      ...openlistResults,
      ...apiResultsFlat,
      ...scriptResultsFlat,
      ...bridgeResultsFlat,
    ];

    flattenedResults = flattenedResults.map((result) => ({
      ...result,
      weight: result.weight ?? weightMap.get(result.source) ?? 0,
    }));

    if (!config.SiteConfig.DisableYellowFilter) {
      flattenedResults = flattenedResults.filter((result) => {
        const typeName = result.type_name || '';
        return !yellowWords.some((word: string) => typeName.includes(word));
      });
    }

    // 按权重降序排序
    flattenedResults.sort((a, b) => {
      const weightA = a.weight ?? 0;
      const weightB = b.weight ?? 0;
      return weightB - weightA;
    });

    const cacheTime = await getCacheTime();

    if (flattenedResults.length === 0) {
      // no cache if empty
      return NextResponse.json({ results: [] }, { status: 200 });
    }

    return NextResponse.json(
      { results: flattenedResults },
      {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
        },
      }
    );
  } catch (error) {
    console.error('[Search] 搜索结果处理失败:', error);
    return NextResponse.json({ error: '搜索失败' }, { status: 500 });
  }
}
