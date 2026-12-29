import { useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { Product } from '../types';
import hocksFallbackImg from '../assets/images/sneaker_promo_hocks_1798557817135.jpg';
import teslaFallbackImg from '../assets/images/sneaker_promo_tesla_1798557815579.jpg';

interface SneakersPromoBannerProps {
  products: Product[];
  onSelectBrandSneakers: (brandQuery: 'hocks' | 'qix' | 'tesla') => void;
  onViewAllSneakers: () => void;
}

interface ModelPriceRow {
  model: string;
  originalPrice: number;
  promoPrice: number;
}

interface PromoBrandConfig {
  id: 'hocks' | 'tesla' | 'qix';
  brandName: string;
  subtitle: string;
  models: ModelPriceRow[];
  fallbackImg?: string;
}

const PROMO_BRANDS: PromoBrandConfig[] = [
  {
    id: 'hocks',
    brandName: 'Hocks',
    subtitle: 'Skatewear Original',
    fallbackImg: hocksFallbackImg,
    models: [
      { model: 'Puff', originalPrice: 368.0, promoPrice: 330.0 },
      { model: 'Concorde', originalPrice: 399.9, promoPrice: 360.0 },
      { model: 'Bold', originalPrice: 429.9, promoPrice: 379.9 },
    ],
  },
  {
    id: 'tesla',
    brandName: 'Tesla',
    subtitle: 'Linha Puff Original',
    fallbackImg: teslaFallbackImg,
    models: [
      { model: 'Flow XL', originalPrice: 389.9, promoPrice: 330.0 },
      { model: 'Coil', originalPrice: 399.9, promoPrice: 360.0 },
      { model: 'Hertz Art', originalPrice: 429.9, promoPrice: 379.9 },
    ],
  },
  {
    id: 'qix',
    brandName: 'Qix',
    subtitle: 'Clássicos Anos 90',
    models: [
      { model: 'Todos os modelos', originalPrice: 429.9, promoPrice: 379.9 },
    ],
  },
];

function formatBrl(value: number): string {
  return value.toFixed(2).replace('.', ',');
}

function findBrandSneakerImage(products: Product[], brandId: 'hocks' | 'qix' | 'tesla'): string | null {
  if (!Array.isArray(products) || products.length === 0) return null;
  const matcher = new RegExp(`\\b${brandId === 'hocks' ? 'hocks?' : brandId}\\b`, 'i');
  const candidate = products.find((p) => {
    const isSneaker =
      p.category === 'calcados' || /\b(tenis|tênis|sneaker)\b/i.test(p.name || '');
    if (!isSneaker) return false;
    if (!matcher.test(p.name || '')) return false;
    return Array.isArray(p.images) && p.images.some((u) => typeof u === 'string' && u.startsWith('http'));
  });
  if (!candidate) return null;
  return candidate.images.find((u) => typeof u === 'string' && u.startsWith('http')) || null;
}

export function SneakersPromoBanner({
  products,
  onSelectBrandSneakers,
  onViewAllSneakers,
}: SneakersPromoBannerProps) {
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  const brandImages = useMemo(
    () => ({
      hocks: findBrandSneakerImage(products, 'hocks'),
      qix: findBrandSneakerImage(products, 'qix'),
      tesla: findBrandSneakerImage(products, 'tesla'),
    }),
    [products]
  );

  return (
    <section
      id="promocao-tenis"
      className="bg-[#09090b] border-b border-zinc-800/80 py-8 sm:py-12 px-4 sm:px-6 lg:px-8"
    >
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Banner Header */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-5 border-b border-zinc-800/80">
          <div className="space-y-2 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-zinc-400">
              <span className="text-[#E50914] font-semibold">Promoção Especial</span>
              <span aria-hidden="true">·</span>
              <span>Tênis Originais</span>
              <span aria-hidden="true">·</span>
              <span>Até 6x sem juros ou Pix</span>
            </div>

            <h2 className="text-3xl sm:text-4xl lg:text-5xl font-bebas tracking-wide text-white leading-[0.98] text-balance">
              Tênis Originais Hocks, Tesla e Qix em Oferta
            </h2>

            <p className="text-sm text-zinc-300 leading-relaxed max-w-xl">
              Valores promocionais já aplicados no catálogo e no checkout. Modelos originais com garantia de fábrica enquanto durarem os estoques.
            </p>
          </div>

          <button
            type="button"
            onClick={onViewAllSneakers}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c90812] text-white text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#09090b]"
          >
            <span>Ver todos os tênis</span>
            <ArrowRight className="w-4 h-4 shrink-0" />
          </button>
        </div>

        {/* 3 Brand Deal Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5 items-stretch">
          {PROMO_BRANDS.map((brand) => {
            const liveImg = brandImages[brand.id];
            const imageSrc =
              liveImg && !failedImages[`live-${brand.id}`]
                ? liveImg
                : brand.fallbackImg && !failedImages[`fallback-${brand.id}`]
                  ? brand.fallbackImg
                  : null;
            const lowestPrice = Math.min(...brand.models.map((m) => m.promoPrice));

            return (
              <button
                key={brand.id}
                type="button"
                onClick={() => onSelectBrandSneakers(brand.id)}
                className="group text-left flex flex-col rounded-xl overflow-hidden bg-[#121216] border border-zinc-800/90 hover:border-[#E50914]/70 transition-all duration-200 hover:-translate-y-0.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
              >
                {/* Uniform 4:3 Studio Frame */}
                <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#0e0e12]">
                  {imageSrc ? (
                    <img
                      src={imageSrc}
                      alt={`Tênis original ${brand.brandName} em promoção`}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={() => {
                        const key =
                          imageSrc === liveImg ? `live-${brand.id}` : `fallback-${brand.id}`;
                        setFailedImages((prev) => ({ ...prev, [key]: true }));
                      }}
                      className="w-full h-full object-cover object-center group-hover:scale-[1.03] transition-transform duration-300"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#19191f] via-[#111116] to-[#09090b] p-6 text-center">
                      <span className="font-bebas text-5xl sm:text-6xl tracking-wider text-white/90 leading-none">
                        {brand.brandName}
                      </span>
                      <span className="mt-2 text-xs text-zinc-400 tracking-wide">
                        Tênis Original · {brand.subtitle}
                      </span>
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-[#121216] via-transparent to-black/20 pointer-events-none" />
                </div>

                {/* Card Copy & Model Pricing Table */}
                <div className="p-4 sm:p-5 flex-1 flex flex-col justify-between gap-4">
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs text-zinc-400">
                        <span>{brand.subtitle}</span>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#E50914] font-semibold">
                          A partir de R$ {formatBrl(lowestPrice)}
                        </span>
                      </div>
                      <h3 className="text-xl sm:text-2xl font-oswald font-bold text-white tracking-wide">
                        Tênis {brand.brandName} Original
                      </h3>
                    </div>

                    <ul className="divide-y divide-zinc-800/70 border-y border-zinc-800/70">
                      {brand.models.map((row) => (
                        <li
                          key={row.model}
                          className="py-2 flex items-center justify-between gap-3 text-xs sm:text-sm tabular-nums"
                        >
                          <span className="text-zinc-200 font-medium truncate">
                            {row.model}
                          </span>
                          <span className="flex items-baseline gap-2 whitespace-nowrap shrink-0">
                            <span className="text-xs text-zinc-500 line-through">
                              R$ {formatBrl(row.originalPrice)}
                            </span>
                            <span className="text-base font-bold font-oswald text-white">
                              R$ {formatBrl(row.promoPrice)}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-zinc-400">
                      Até 6x de R$ {(lowestPrice / 6).toFixed(2).replace('.', ',')} sem juros
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold text-white group-hover:text-[#E50914] transition-colors whitespace-nowrap shrink-0">
                      <span>Ver {brand.brandName}</span>
                      <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
