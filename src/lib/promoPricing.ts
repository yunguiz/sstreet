export interface SneakerPromoPricingMatch {
  id: string;
  label: string;
  originalPrice: number;
  price: number;
}

interface SneakerPromoRule extends SneakerPromoPricingMatch {
  matches: (normalizedName: string) => boolean;
}

const APPAREL_OR_ACCESSORY_RE =
  /\b(camis(?:et)?a|blusa|moletom|hoodie|jaqueta|corta[\s-]*vento|polo|regata|calca|bermuda|short|bone|bucket|gorro|touca|meia|bag|bolsa|mochila|pochete|carteira|cinto|oculos|chaveiro|cadarco|lace|sueter|casaco)\b/i;

const FOOTWEAR_KEYWORD_RE = /\b(tenis|sneaker|calcado|sapato)\b/i;

const SNEAKER_PROMO_RULES: SneakerPromoRule[] = [
  {
    id: 'hocks-puff',
    label: 'Hocks Puff',
    originalPrice: 368.0,
    price: 330.0,
    matches: (name) => /\bhocks?\b/i.test(name) && /\bpuff\b/i.test(name),
  },
  {
    id: 'hocks-concorde',
    label: 'Hocks Concorde',
    originalPrice: 399.9,
    price: 360.0,
    matches: (name) => /\bhocks?\b/i.test(name) && /\bconcorde?\b/i.test(name),
  },
  {
    id: 'hocks-bold',
    label: 'Hocks Bold',
    originalPrice: 429.9,
    price: 379.9,
    matches: (name) => /\bhocks?\b/i.test(name) && /\bbold\b/i.test(name),
  },
  {
    id: 'tesla-coil',
    label: 'Tesla Coil',
    originalPrice: 399.9,
    price: 360.0,
    matches: (name) => /\btesla\b/i.test(name) && /\bcoil\b/i.test(name),
  },
  {
    id: 'tesla-hertz-art',
    label: 'Tesla Hertz Art',
    originalPrice: 429.9,
    price: 379.9,
    matches: (name) => /\btesla\b/i.test(name) && /\bhertz\b/i.test(name) && /\bart\b/i.test(name),
  },
  {
    id: 'tesla-flow-xl',
    label: 'Tesla Flow XL',
    originalPrice: 389.9,
    price: 330.0,
    matches: (name) => /\btesla\b/i.test(name) && /\bflow\b/i.test(name) && /\bxl\b/i.test(name),
  },
  {
    id: 'qix-all',
    label: 'Qix',
    originalPrice: 429.9,
    price: 379.9,
    matches: (name) => /\bqix\b/i.test(name),
  },
];

function normalizePromoText(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function getSneakerPromoPricing(input: {
  name?: string;
  category?: string;
  subcategory?: string;
}): SneakerPromoPricingMatch | null {
  const normalizedName = normalizePromoText(input.name);
  if (!normalizedName) return null;

  const normalizedCategory = normalizePromoText(input.category);
  const normalizedSubcategory = normalizePromoText(input.subcategory);
  const hasFootwearCategory =
    FOOTWEAR_KEYWORD_RE.test(normalizedCategory) ||
    FOOTWEAR_KEYWORD_RE.test(normalizedSubcategory) ||
    normalizedCategory === 'calcados' ||
    normalizedCategory === 'sneakers' ||
    normalizedSubcategory === 'sneakers' ||
    normalizedSubcategory === 'calcados';
  const hasFootwearKeyword = FOOTWEAR_KEYWORD_RE.test(normalizedName);
  const looksLikeApparelOrAccessory = APPAREL_OR_ACCESSORY_RE.test(normalizedName);

  // Protect apparel/accessories (e.g. Camiseta Qix, Boné Hocks, Meia Tesla) from sneaker discounts
  if (looksLikeApparelOrAccessory && !hasFootwearKeyword) {
    return null;
  }

  for (const rule of SNEAKER_PROMO_RULES) {
    if (!rule.matches(normalizedName)) continue;

    // For broad brand rule ("Todos QIX"), require footwear context so non-sneaker Qix items stay untouched
    if (rule.id === 'qix-all' && !hasFootwearCategory && !hasFootwearKeyword) {
      return null;
    }

    return {
      id: rule.id,
      label: rule.label,
      originalPrice: rule.originalPrice,
      price: rule.price,
    };
  }

  return null;
}

export function resolveEffectiveProductPricing(
  input: {
    name?: string;
    category?: string;
    subcategory?: string;
  },
  basePrice: number,
  fallbackOriginalMultiplier = 1.3
): { price: number; originalPrice: number; promoApplied: boolean } {
  const promo = getSneakerPromoPricing(input);
  if (promo) {
    return {
      price: promo.price,
      originalPrice: promo.originalPrice,
      promoApplied: true,
    };
  }

  const safeBase = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : 119.9;
  return {
    price: safeBase,
    originalPrice: Math.round(safeBase * fallbackOriginalMultiplier),
    promoApplied: false,
  };
}
