import { Product } from '../../products/product.entity';
import { stripHtml } from './text.util';

export type Profile = 'laptop' | 'monitor' | 'software' | 'other';
export type Specs = Record<string, string>;

export const groupPatterns = {
  laptop: /\b(laptop|notebook|may tinh xach tay|thinkpad|thinkbook|ideapad|macbook|elitebook|probook|latitude|vostro|vivobook|zenbook|expertbook|travelmate|mtxt)\b/i,
  monitor: /\b(man hinh|monitor|display monitor)\b/i,
  software: /\b(phan mem|software|license|licence|microsoft office|microsoft 365|antivirus|kaspersky|autocad)\b/i,
};

export function normalized(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .replace(/\s+/g, ' ').trim();
}

export function profileFor(category: string, text: string): Profile {
  const catalogGroup = normalized(category);
  const description = normalized(text);
  for (const [profile, pattern] of Object.entries(groupPatterns)) {
    if (pattern.test(catalogGroup)) return profile as Profile;
  }
  if (groupPatterns.laptop.test(description) || hasLaptopSpecs(text)) return 'laptop';
  if (groupPatterns.monitor.test(description)) return 'monitor';
  if (groupPatterns.software.test(description)) return 'software';
  return 'other';
}

const screenSize = /\b\d{2}(?:[.,]\d{1,2})?\s*(?:["″”]|[- ]?inch\b|(?=[ -]*(?:[FQW]HD|UHD|WUXGA|WQXGA|[248](?:[.,]\d)?K)\b))/i;
const resolution = /(?<![a-z.])(?:\d{3,4}\s*[x×]\s*\d{3,4}|W?QHD|[FU]HD|WUXGA|WQXGA|[248](?:[.,]\d)?K|HD)\b(?:\+)?/i;
const laptopCpu = /\b(?:i[3579][ -]*\d{4,5}(?:[a-z]{1,3}\d?)?|core\s+[357][\s-]+\d{3}[a-z]{1,3}|(?:core\s+)?ultra\s*[579](?:[\s-]+\d{3}[a-z]{0,3})?|ryzen\s*(?:ai\s*)?[3579](?:[\s-]+(?:(?:pro|hx)[\s-]+)?\d{3,4}[a-z]{0,3})?|apple\s+m[1-9](?:\s+(?:pro|max|ultra))?|snapdragon\s+x(?:\s+(?:elite|plus))?|n\d{3}|[123][2356789]\dV(?=\s*[,/]?\s*(?:\d{1,3}\s*G(?:B)?\b|RAM\b)))\b/i;

function hasLaptopSpecs(text: string) {
  const cpu = text.match(laptopCpu)?.[0];
  const size = text.match(screenSize)?.[0];
  const inches = size ? displayInches(size) : 0;
  return !!cpu && /(?:u|p|h|hs|hx|hk|v|g[47])$/i.test(cpu) && inches >= 10 && inches <= 18;
}

export const criteria = {
  laptop: {
    core: {
      CPU: laptopCpu,
      RAM: /\b(?:ram\s*[:=-]?\s*\d+\s*g(?:b)?\b|\d+\s*g(?:b)?\s*(?:ram|(?:lp)?ddr[345]x?|sodimm)\b|(?:lp)?ddr[345]x?\s*[:=-]?\s*\d+\s*g(?:b)?\b)/i,
      SSD: /\b(?:\d+(?:[.,]\d+)?\s*[GT]B?\s*(?:(?:PCIe|NVMe|M\.2)\s*){0,3}(?:SSD|NVMe|PCIe)\b|(?:SSD|NVMe)\s*[:=(-]?\s*\d+(?:[.,]\d+)?\s*[GT]B?\b|\b(?:256|512|1024)\s*GB\b(?=[^,;/]{0,16}\bSSD\b))/i,
      'Kích thước màn hình': screenSize,
      'Độ phân giải': resolution,
    },
    optional: {
      'Hệ điều hành': /\b(?:không\s+(?:có\s+)?(?:hệ điều hành|windows)|no\s*(?:os|windows)|non[- ]?os|free\s*dos|(?:windows|win)\s*(?:10|11)(?:\s+(?:home|pro))?|linux|ubuntu|macos)\b/i,
      'Vân tay': /\b(?:(?:không\s+(?:có\s+)?|no\s+)?(?:vân tay|fingerprint|fp|fpr)(?:\s+reader)?)\b/i,
      'Đèn bàn phím': /\b(?:(?:không\s+(?:có\s+)?|no\s+|non[- ]?)?(?:đèn bàn phím|backlit\s+keyboard|keyboard\s+backlight|led[_ -]?kb))\b/i,
      'Cảm ứng': /\b(?:non[- ]?touch|no\s+touch|touch(?:screen)?|cảm ứng)\b/i,
    },
  },
  monitor: {
    core: {
      'Kích thước màn hình': screenSize,
      'Độ phân giải': resolution,
      'Cổng kết nối': /\b(?:HDMI|DisplayPort|USB[- ]C|VGA|DVI)\b/gi,
    },
    optional: {
      'Tần số quét': /\b\d{2,3}\s*Hz\b/i,
      'Tấm nền': /\b(?:IPS|OLED|VA|TN)\b/i,
    },
  },
  software: {
    core: {
      'Phiên bản': /\b(?:windows\s*(?:10|11)(?:\s+(?:home|pro|enterprise))?|20[123]\d|365|v\d+(?:\.\d+)+|version\s+\d+(?:\.\d+)*)\b/i,
      'Loại giấy phép': /\b(?:OEM|ESD|FPP|CSP|volume(?:\s+license)?|retail|subscription|perpetual|thuê bao|vĩnh viễn)\b/i,
    },
    optional: {
      'Thời hạn': /\b\d+\s*(?:tháng|năm|months?|years?)\b/i,
      'Số thiết bị/người dùng': /\b\d+\s*(?:PCs?|devices?|users?|thiết bị|người dùng)\b/i,
    },
  },
  other: { core: {}, optional: {} },
};

export function extractSpecs(profile: Profile, text: string, warranty?: number | null) {
  const rules: Record<string, RegExp> = { ...criteria[profile].core, ...criteria[profile].optional };
  const values: Record<string, string> = {};
  for (const [label, pattern] of Object.entries(rules)) {
    const matches = pattern.global ? [...text.matchAll(pattern)].map((match) => match[0])
      : [text.match(pattern)?.[0]].filter((value): value is string => !!value);
    if (matches.length) values[label] = [...new Map(matches.map((value) => [normalized(value), value])).values()].join(', ');
  }
  if (profile === 'laptop') {
    // S1 titles also write "CPU / 16G / 512GSSD" or "1 x 16 GB/512 GB SSD".
    const layout = text.match(/\b(?:(\d+)\s*[x×]\s*)?(\d{1,3}\s*GB?)\s*[,/|]\s*(?:SSD\s*[:=-]?\s*)?(\d+(?:[.,]\d+)?\s*[GT]B?)\s*(?:SSD|NVMe)?(?=\s*(?:[,/|;)]|$))/i);
    if (layout && !values.RAM) {
      const memory = capacityGb(layout[2]);
      const modules = Number(layout[1] ?? 1);
      if (values.SSD && memory !== null && modules * memory <= 128) {
        values.RAM = modules === 1 ? layout[2] : (modules * memory) + ' GB';
      }
    }
    const size = text.match(screenSize);
    if (size?.index != null) {
      // Prefer the resolution next to the display size, not a later FHD webcam.
      const nearby = text.slice(size.index + size[0].length, size.index + size[0].length + 36)
        .match(resolution);
      if (nearby && nearby.index != null && !/\b(?:cam|webcam|wc)\b/i.test(nearby.input?.slice(0, nearby.index) ?? '')) {
        values['Độ phân giải'] = nearby[0];
      } else {
        const found = text.match(resolution);
        if (found?.index != null &&
          /\b(?:cam|webcam|wc)\b/i.test(text.slice(Math.max(0, found.index - 12), found.index + found[0].length + 12))) {
          delete values['Độ phân giải'];
        }
      }
    }
  }
  const listedWarranty = text.match(/\b(?:warranty|bảo hành)\s*:?\s*(\d{1,3})\s*(năm|tháng|years?|months?)\b/i)
    ?? text.match(/\b(\d{1,2})\s*(yrs?|years?|năm)\b/i);
  const months = warranty ?? (listedWarranty ? Number(listedWarranty[1]) * (/năm|^y/i.test(listedWarranty[2]) ? 12 : 1) : null);
  if (months != null) values['Bảo hành'] = months === 0 ? 'Không bảo hành' : months + ' tháng';
  return values;
}

export function capacityGb(value: string) {
  const match = value.match(/(\d+(?:[.,]\d+)?)\s*([GT])B?/i);
  return match ? Number(match[1].replace(',', '.')) * (match[2].toUpperCase() === 'T' ? 1024 : 1) : null;
}

function displayInches(value: string) {
  return Number(value.match(/\d{2}(?:[.,]\d+)?/)?.[0].replace(',', '.'));
}

const RESOLUTIONS: Record<string, string> = {
  fhd: '1920x1080', 'fhd+': '1920x1200', wuxga: '1920x1200',
  qhd: '2560x1440', wqhd: '2560x1440', 'qhd+': '2560x1600', wqxga: '2560x1600',
  '2.8k': '2880x1800', uhd: '3840x2160', '4k': '3840x2160',
};

function cpuModel(cpu: string) {
  const text = normalized(cpu);
  const ultraModel = text.match(/\b(?:ultra\s*[579][\s-]*)?(\d{3}[vhu])\b/);
  if (ultraModel && (text.includes('ultra') || /^\d{3}v$/.test(text))) {
    return 'ultra-' + ultraModel[1];
  }
  return text.replace(/[^a-z0-9]/g, '');
}

export function sameSpec(label: string, left: string, right: string) {
  if (label === 'RAM' || label === 'SSD') {
    const a = capacityGb(left);
    const b = capacityGb(right);
    if (a !== null && b !== null) return a === b;
  }
  if (label === 'CPU') return cpuModel(left) === cpuModel(right);
  if (label === 'Kích thước màn hình') return displayInches(left) === displayInches(right);
  const compact = (value: string) => normalized(value).replace(/\bwindows\b/g, 'win')
    .replace(/[\s"″”:]+/g, '').replace('×', 'x').replace(',', '.');
  const a = compact(left);
  const b = compact(right);
  return label === 'Độ phân giải' ? (RESOLUTIONS[a] ?? a) === (RESOLUTIONS[b] ?? b) : a === b;
}

export function identifiers(text: string): string[] {
  const tokens = text.match(/[a-z0-9][a-z0-9_.\/-]{2,254}/gi) ?? [];
  return [...new Set(tokens.map((word) => word.replace(/[./-]+$/, '')))]
    .filter((word) => /[a-z]/i.test(word) && /\d/.test(word) && !/^\d+(?:gb|tb|hz|mb|inch)$/i.test(word))
    .slice(0, 40);
}

export function partNumber(product: Product, expected?: string) {
  const name = product.productName;
  const text = name + ' ' + stripHtml(product.description);
  const explicit = [...text.matchAll(/\b(?:P\s*\/\s*N|PN|MPN|part\s*(?:number|no\.?)|mã linh kiện)\s*[:#=]?\s*([a-z0-9][a-z0-9_.\/-]{2,254})/gi)]
    .map((match) => match[1].replace(/[./-]+$/, ''));
  const clean = (word: string) => word.replace(/_\d{1,2}y$/i, '');
  const bracketed = [...name.matchAll(/\(([a-z0-9-]{4,30}(?:_\d{1,2}y)?)\)/gi)]
    .map((match) => clean(match[1]))
    .filter((word) => /[a-z]/i.test(word) && /\d/.test(word));
  const nameIds = identifiers(name).map(clean).filter((word) =>
    !/^(?:i[3579]-?\d{4,5}[a-z]{0,3}|\d+[gt]b?(?:ssd)?|\d+(?:fhd|uhd|hz))$/i.test(word),
  );
  const embedded = [...new Set(nameIds.filter((word) => /^(?=.*[a-z])(?=.*\d)[a-z0-9-]{8,30}$/i.test(word)))];
  if (expected) {
    const values = [...explicit, ...bracketed, ...nameIds];
    return values.find((word) => normalized(clean(word)) === normalized(clean(expected))) ?? null;
  }
  return explicit[0] ?? bracketed[0] ?? (embedded.length === 1 ? embedded[0] : null);
}

export function productText(product: Product) {
  return (product.productName + ' ' + stripHtml(product.description)).trim().slice(0, 4500);
}

export function isOutOfStock(product: Product) {
  return product.stock != null && product.stock <= 0;
}

export function catalogItem(product: Product, matchedPn?: string) {
  return {
    id: product.id,
    productCode: product.productCode,
    productName: product.productName,
    pn: partNumber(product, matchedPn),
    price: product.price ?? null,
    stock: product.stock ?? null,
    syncedAt: product.syncedAt ?? null,
  };
}
