/* 繁简转换 —— 独立客户端模块。
 *
 * opencc-js 的字典很大，因此只在真正需要转换时动态加载。
 * 这样首页和播放页的 first-load JavaScript 不会包含整套字典。
 */

type OpenCCConverter = (text: string) => string;

let danmakuConverter: OpenCCConverter | null = null;
let danmakuConverterPromise: Promise<OpenCCConverter | null> | null = null;

/**
 * 加载繁简转换器（from: hk → to: cn）。同一进程只加载一次。
 * 仅客户端可调用；服务端（SSR）下直接返回 null。
 */
export function loadTraditionalToSimplifiedConverter(): Promise<OpenCCConverter | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (danmakuConverter) return Promise.resolve(danmakuConverter);
  if (!danmakuConverterPromise) {
    danmakuConverterPromise = import('opencc-js')
      .then(({ Converter }) => {
        danmakuConverter = Converter({ from: 'hk', to: 'cn' });
        return danmakuConverter;
      })
      .catch((error) => {
        console.error('初始化繁简转换器失败:', error);
        danmakuConverter = null;
        return null;
      });
  }
  return danmakuConverterPromise;
}

export function convertDanmakuText(text: string): string {
  if (
    typeof window === 'undefined' ||
    localStorage.getItem('danmakuTraditionalToSimplified') !== 'true'
  ) {
    return text;
  }

  // 首次调用时开始加载，字典尚未就绪前保留原文。
  if (!danmakuConverter) {
    void loadTraditionalToSimplifiedConverter();
    return text;
  }

  try {
    return danmakuConverter(text);
  } catch (error) {
    console.error('弹幕繁简转换失败:', error);
    return text;
  }
}
