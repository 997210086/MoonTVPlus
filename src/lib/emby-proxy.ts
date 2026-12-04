import { NextRequest } from 'next/server';

import { getAuthInfoFromCookie } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { hasFeaturePermission } from '@/lib/permissions';

function isWithinBaseUrl(targetUrl: URL, baseValue: string): boolean {
  try {
    const baseUrl = new URL(baseValue);
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    return (
      targetUrl.protocol === baseUrl.protocol &&
      targetUrl.host === baseUrl.host &&
      (targetUrl.pathname === basePath ||
        targetUrl.pathname.startsWith(`${basePath}/`))
    );
  } catch {
    return false;
  }
}

export async function canUseEmbyProxy(
  request: NextRequest,
  targetUrlValue: string
): Promise<boolean> {
  const authInfo = getAuthInfoFromCookie(request);
  if (
    !authInfo?.username ||
    !(await hasFeaturePermission(authInfo.username, 'emby'))
  ) {
    return false;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetUrlValue);
  } catch {
    return false;
  }

  const config = await getConfig();
  const sources = config.EmbyConfig?.Sources || [];
  return sources.some(
    (source) =>
      source.enabled &&
      source.ServerURL &&
      isWithinBaseUrl(targetUrl, source.ServerURL)
  );
}

export async function getEmbyProxyHeaders(
  targetUrlValue: string
): Promise<Record<string, string>> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(targetUrlValue);
  } catch {
    return {};
  }

  const config = await getConfig();
  const source = (config.EmbyConfig?.Sources || []).find(
    (item) =>
      item.enabled &&
      item.ServerURL &&
      isWithinBaseUrl(targetUrl, item.ServerURL)
  );
  const token = source?.ApiKey || source?.AuthToken;
  return token ? { 'X-Emby-Token': token } : {};
}
