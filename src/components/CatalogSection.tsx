import { useState, useMemo, useEffect } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { motion } from 'motion/react';
import { collection, onSnapshot } from 'firebase/firestore';
import { Product, ProductCategory, ProductSubcategory } from '../types';
import { ProductCard } from './ProductCard';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { cleanDescription } from '../lib/cleanHtml';
import { filterVisibleProducts, isAlwaysVisibleCatalogItem } from '../lib/hiddenProducts';
import { resolveEffectiveProductPricing } from '../lib/promoPricing';
import { matchesBrandFilter } from '../data/brands';
import {
  detectColorFromText,
  inferStoreCategory,
  normalizeColorName,
  normalizeColorOptions,
  parseBlingVariantMeta,
  sortPreferredProductImages,
  sortSizes,
  unifyProductsByColor,
} from '../lib/catalogVariants';

interface CatalogSectionProps {
  products: Product[];
  activeCategory: ProductCategory | 'all';
  activeSubcategory?: string;
  brandFilter?: string;
  onClearBrandFilter?: () => void;
  favorites: string[];
  isCatalogLive?: boolean;
  isLoadingCatalog?: boolean;
  catalogCount?: number;
  onToggleFavorite: (productId: string) => void;
  onSelectCategory: (cat: ProductCategory | 'all', subcat?: string) => void;
  onOpenProduct: (product: Product, initialColor?: string) => void;
  onQuickAdd: (product: Product, preferredColor?: string) => void;
}

function getNumericBlingId(product: Product): number {
  const raw = String(product.integration?.blingId || product.id || '').replace(/\D/g, '');
  return parseInt(raw, 10) || 0;
}

function isLowResOrBrokenImage(url?: string): boolean {
  const u = String(url || '').toLowerCase().trim();
  if (!u) return true;
  if (u.includes('/src/assets/')) return true;
  if (u.includes('streetstore-fallback')) return true;
  if (u.includes('/t/') || u.includes('/p/') || u.includes('miniatura')) return true;
  return false;
}

function inferStoreCategoryAndSubcategory(
  rawCat: unknown,
  rawSubcat: unknown,
  productName: string
): { category: ProductCategory; subcategory: ProductSubcategory } {
  return inferStoreCategory(
    productName,
    String(rawCat || ''),
    String(rawSubcat || '')
  );
}

function mapFirestoreDocToProduct(docId: string, data: Record<string, unknown>): Product {
  const name = String(data.nome || data.name || 'Peça Street Store').trim() || 'Peça Street Store';
  const { category, subcategory } = inferStoreCategoryAndSubcategory(
    data.categoriaStore ?? data.categoria ?? data.category,
    data.subcategoriaStore ?? data.subcategory,
    name
  );

  const rawPrice = Number(data.preco ?? data.price ?? 0);
  const safeBasePrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 99.9;
  const pricing = resolveEffectiveProductPricing(
    { name, category, subcategory },
    safeBasePrice,
    1.25
  );
  const price = pricing.price;
  const rawOriginal = Number(data.originalPrice ?? 0);
  const originalPrice = pricing.promoApplied
    ? pricing.originalPrice
    : (Number.isFinite(rawOriginal) && rawOriginal > price ? rawOriginal : pricing.originalPrice);

  const variacoesEntries =
    data.variacoes && typeof data.variacoes === 'object' && !Array.isArray(data.variacoes)
      ? Object.values(data.variacoes as Record<string, Record<string, unknown>>)
      : [];

  const variantsList =
    variacoesEntries.length > 0
      ? variacoesEntries.map((v) => {
          const parsedMeta = v?.nome
            ? parseBlingVariantMeta({ nome: String(v.nome), isParentContainer: false })
            : null;
          const rawSize = parsedMeta?.hasExplicitSize
            ? parsedMeta.size
            : String(v.tamanho || parsedMeta?.size || 'Tamanho Único');
          const rawColor = parsedMeta?.color?.name || normalizeColorName(String(v.cor || ''));
          const vImgs = sortPreferredProductImages(
            Array.isArray(v.imagens) ? (v.imagens as string[]) : [],
            typeof v.imagemURL === 'string' ? [v.imagemURL] : [],
            typeof v.image === 'string' ? [v.image] : []
          );
          const rawVarImg = vImgs[0] || '';
          return {
            id: Number(v.blingId || 0) || 0,
            sku: String(v.codigo || ''),
            price: pricing.promoApplied ? price : (Number(v.preco || price) || price),
            stock: Math.max(0, Number(v.estoque ?? 0) || 0),
            size: sortSizes([rawSize])[0] || 'Tamanho Único',
            ...(rawColor ? { color: rawColor } : {}),
            ...(rawVarImg ? { image: rawVarImg } : {}),
            ...(vImgs.length > 0 ? { images: vImgs } : {}),
          };
        })
      : undefined;

  const variacoesStock = variantsList
    ? variantsList.reduce((sum, v) => sum + v.stock, 0)
    : 0;
  const rawStock = Number(data.estoque ?? data.stockCount ?? 0);
  const directStock = Number.isFinite(rawStock) ? Math.max(0, rawStock) : 0;
  const stockCount = variantsList && variantsList.length > 0 ? variacoesStock : directStock;

  const docImagens = Array.isArray(data.imagens) ? (data.imagens as string[]) : [];
  const docImages = Array.isArray(data.images) ? (data.images as string[]) : [];
  const fallbackCover =
    docImagens.length === 0 && docImages.length === 0 && typeof data.imagemURL === 'string'
      ? [data.imagemURL]
      : [];
  const images = sortPreferredProductImages(docImagens, docImages, fallbackCover);

  const inStockVariants = (variantsList || []).filter((v) => v.stock > 0);
  const metaVariants = inStockVariants.length > 0 ? inStockVariants : (variantsList || []);
  const activeVariantSizes = sortSizes(
    metaVariants.map((v) => v.size || '').filter(Boolean)
  );
  const rawSizes = Array.isArray(data.tamanhos)
    ? data.tamanhos
    : Array.isArray(data.sizes)
      ? data.sizes
      : [];
  const docSizes = rawSizes.map((s) => String(s || '').trim()).filter(Boolean);
  const finalSizes =
    variantsList && variantsList.length > 0
      ? (activeVariantSizes.length > 0 ? activeVariantSizes : ['Tamanho Único'])
      : (docSizes.length > 0 ? sortSizes(docSizes) : ['Tamanho Único']);

  const inStockVarColors = inStockVariants.map((v) => v.color).filter(Boolean) as string[];
  const rawColors = Array.isArray(data.cores)
    ? data.cores
    : Array.isArray(data.colors)
      ? data.colors
      : [];
  const fallbackTitleColor =
    inStockVarColors.length === 0 && rawColors.length === 0
      ? detectColorFromText(name)
      : null;
  const finalColors = normalizeColorOptions(
    inStockVarColors.length > 0
      ? inStockVarColors
      : (rawColors.length > 0 ? rawColors : (fallbackTitleColor ? [fallbackTitleColor] : []))
  );

  const colorImages: Record<string, string[]> = {};
  for (const v of inStockVariants) {
    if (!v.color) continue;
    const vPool = sortPreferredProductImages(
      Array.isArray((v as { images?: string[] }).images) ? (v as { images?: string[] }).images : [],
      v.image ? [v.image] : []
    );
    if (vPool.length > 0) {
      colorImages[v.color] = sortPreferredProductImages(colorImages[v.color] || [], vPool);
    }
  }

  const cleanedDesc =
    cleanDescription(String(data.descricao || data.description || '')) ||
    `${name} — Drop oficial Street Store com acabamento reforçado e envio rápido.`;

  const numericIdSeed = parseInt(String(data.blingId || docId).replace(/\D/g, ''), 10) || 7;
  const sku = String(data.codigo || `BLING-${docId}`).trim() || `BLING-${docId}`;

  return {
    id: docId,
    name,
    category,
    subcategory,
    price,
    originalPrice,
    tag: stockCount > 0 && stockCount <= 3 ? 'POUCAS UNIDADES' : null,
    rating: Number((4.8 + (numericIdSeed % 3) / 10).toFixed(1)),
    reviewsCount: 14 + (numericIdSeed % 35),
    images,
    ...(Object.keys(colorImages).length > 0 ? { colorImages } : {}),
    sizes: finalSizes,
    colors: finalColors,
    description: cleanedDesc,
    stockCount,
    details: {
      composition:
        category === 'calcados'
          ? 'Solado em borracha vulcanizada de alta durabilidade'
          : category === 'acessorios'
            ? 'Material premium de alta durabilidade'
            : '100% Algodão Premium Heavyweight',
      weight:
        category === 'calcados'
          ? '900g o par'
          : category === 'acessorios'
            ? '120g'
            : '380g/m² Heavyweight',
      modelInfo:
        category === 'acessorios'
          ? 'Tamanho e formato ergonômico'
          : 'Modelagem autêntica Street Store',
      origin: 'Itabira - MG // Street Store Oficial',
    },
    integration: {
      sku,
      barcode: sku,
      blingId: String(data.blingId || docId),
      weightGrams: 450,
      dimensionsCm: { width: 28, height: 12, depth: 32 },
    },
    variantsList,
  };
}

export function CatalogSection({
  products,
  activeCategory,
  activeSubcategory,
  brandFilter,
  onClearBrandFilter,
  favorites,
  isCatalogLive = false,
  isLoadingCatalog = false,
  onToggleFavorite,
  onSelectCategory,
  onOpenProduct,
  onQuickAdd
}: CatalogSectionProps) {
  const [sortBy, setSortBy] = useState<'relevance' | 'price-asc' | 'price-desc' | 'rating'>('relevance');
  const [visibleCount, setVisibleCount] = useState(12);
  const [firestoreProducts, setFirestoreProducts] = useState<Product[]>([]);
  const [isLoadingFirestore, setIsLoadingFirestore] = useState(true);

  // Real-time listener on Firestore `products` collection with safe fallback
  useEffect(() => {
    const productsRef = collection(db, 'products');
    const unsubscribe = onSnapshot(
      productsRef,
      (snapshot) => {
        const mapped: Product[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as Record<string, unknown>;
          if (data?.ativo === false) return;
          const prod = mapFirestoreDocToProduct(docSnap.id, data);
          if ((prod.stockCount ?? 0) > 0 || isAlwaysVisibleCatalogItem(prod)) {
            mapped.push(prod);
          }
        });
        mapped.sort((a, b) => getNumericBlingId(b) - getNumericBlingId(a));
        const visibleSorted = filterVisibleProducts<Product>(mapped).map((p, idx) => ({
          ...p,
          tag: (p.stockCount ?? 0) <= 0 ? null : (p.tag || (idx < 16 ? 'NOVO DROP' : null)),
        }));
        setFirestoreProducts(visibleSorted);
        setIsLoadingFirestore(false);
      },
      (error) => {
        setIsLoadingFirestore(false);
        try {
          handleFirestoreError(error, OperationType.LIST, 'products');
        } catch (structuredErr) {
          console.warn('[CatalogSection Firestore Listener]:', structuredErr);
        }
      }
    );

    return () => unsubscribe();
  }, []);

  // When live Bling catalog is active, keep it authoritative so deleted/0-stock items are never resurrected from Firestore
  const catalogSourceProducts = useMemo(() => {
    const getKey = (p: Product) =>
      String(p.integration?.blingId || p.id || '').replace(/^bling-/, '').trim() || p.name;

    const firestoreByKey = new Map<string, Product>();
    for (const fp of firestoreProducts) {
      firestoreByKey.set(getKey(fp), fp);
    }

    const mergedByKey = new Map<string, Product>();
    if (!isCatalogLive) {
      for (const fp of firestoreProducts) {
        mergedByKey.set(getKey(fp), fp);
      }
    }

    for (const ap of products) {
      const key = getKey(ap);
      const existingFp = firestoreByKey.get(key);
      const apiSorted = sortPreferredProductImages(ap.images);
      const apiHasGood = apiSorted.some((u) => !isLowResOrBrokenImage(u));
      const fpSorted = existingFp ? sortPreferredProductImages(existingFp.images) : [];
      const fpHasGood = fpSorted.some((u) => !isLowResOrBrokenImage(u));

      if (apiHasGood || !fpHasGood) {
        mergedByKey.set(key, {
          ...ap,
          images: apiSorted.length > 0 ? apiSorted : ap.images,
        });
      } else {
        mergedByKey.set(key, {
          ...ap,
          images: fpSorted,
          ...(existingFp?.colorImages ? { colorImages: existingFp.colorImages } : {}),
        });
      }
    }

    const visibleMerged = filterVisibleProducts<Product>(Array.from(mergedByKey.values()));
    return unifyProductsByColor(visibleMerged).sort(
      (a, b) => getNumericBlingId(b) - getNumericBlingId(a)
    );
  }, [products, firestoreProducts, isCatalogLive]);

  // Reset pagination whenever user changes category, subcategory, brand, or sort
  useEffect(() => {
    setVisibleCount(12);
  }, [activeCategory, activeSubcategory, brandFilter, sortBy]);

  const categories = [
    { id: 'all', label: 'TODOS OS DROPS', cat: 'all' as const, subcat: undefined },
    { id: 'roupas', label: 'ROUPAS', cat: 'roupas' as const, subcat: undefined },
    { id: 'moletons', label: 'MOLETOMS', cat: 'roupas' as const, subcat: 'hoodies' },
    { id: 'calcados', label: 'CALÇADOS & SNEAKERS', cat: 'calcados' as const, subcat: undefined },
    { id: 'acessorios', label: 'ACESSÓRIOS', cat: 'acessorios' as const, subcat: undefined },
  ];

  const filteredProducts = useMemo(() => {
    let list = catalogSourceProducts.filter(
      p => (p.stockCount ?? 0) > 0 || isAlwaysVisibleCatalogItem(p)
    );

    // Filter by brand name & aliases if active
    if (brandFilter) {
      list = list.filter(p => matchesBrandFilter(p, brandFilter));
    }

    // Filter by main category & subcategory
    if (activeCategory !== 'all') {
      list = list.filter(p => p.category === activeCategory);
    }

    if (activeSubcategory && activeSubcategory !== 'all') {
      if (activeSubcategory === 'hoodies') {
        list = list.filter(p =>
          p.subcategory === 'hoodies' ||
          (p.name || '').toLowerCase().includes('moletom') ||
          (p.name || '').toLowerCase().includes('hoodie') ||
          (p.name || '').toLowerCase().includes('corta vento') ||
          (p.name || '').toLowerCase().includes('jaqueta')
        );
      } else {
        list = list.filter(p => p.subcategory === activeSubcategory);
      }
    }

    // Sort by selected option (default: newest registered Bling products first)
    if (sortBy === 'price-asc') {
      list.sort((a, b) => a.price - b.price);
    } else if (sortBy === 'price-desc') {
      list.sort((a, b) => b.price - a.price);
    } else if (sortBy === 'rating') {
      list.sort((a, b) => b.rating - a.rating);
    } else {
      list.sort((a, b) => getNumericBlingId(b) - getNumericBlingId(a));
    }

    return list;
  }, [catalogSourceProducts, brandFilter, activeCategory, activeSubcategory, sortBy]);

  // Paginated drop display (8 to 12 items initially, expanding by 12 per click)
  const displayedProducts = useMemo(() => {
    return filteredProducts.slice(0, visibleCount);
  }, [filteredProducts, visibleCount]);

  return (
    <section id="catalogo" className="py-10 sm:py-16 bg-[#0A0A0A] border-b border-[#1A1A1A] overflow-hidden">
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8">

        {/* Clean Controls Bar with Scroll Reveal */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-40px' }}
          transition={{ duration: 0.5, ease: 'easeOut' }}
          className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 sm:gap-4 pb-4 sm:pb-6 border-b border-[#1E1E1E]"
        >
          {/* Main Category Tabs with MOLETOMS alongside ROUPAS */}
          <div className="flex items-center gap-1.5 sm:gap-2 overflow-x-auto no-scrollbar pb-1 max-w-full">
            {categories.map((cat) => {
              const isActive = cat.id === 'all'
                ? activeCategory === 'all' && !activeSubcategory
                : cat.id === 'moletons'
                ? activeCategory === 'roupas' && activeSubcategory === 'hoodies'
                : cat.id === 'roupas'
                ? activeCategory === 'roupas' && activeSubcategory !== 'hoodies'
                : activeCategory === cat.id;

              return (
                <button
                  key={cat.id}
                  onClick={() => onSelectCategory(cat.cat, cat.subcat)}
                  className={`px-3 sm:px-4 py-1.5 sm:py-2 text-[11px] sm:text-xs font-black uppercase tracking-wider rounded-lg transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-[#E50914] text-white shadow-md shadow-red-950/60'
                      : 'bg-[#141414] hover:bg-[#1E1E1E] text-zinc-400 hover:text-white border border-zinc-800'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          {/* Sort Selector */}
          <div className="flex items-center gap-3 self-end sm:self-auto shrink-0 flex-wrap">
            <div className="flex items-center gap-2 bg-[#141414] border border-zinc-800 rounded-lg px-2.5 sm:px-3 py-1.5 sm:py-2 text-xs">
              <ArrowUpDown className="w-3.5 h-3.5 text-zinc-400" />
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as 'relevance' | 'price-asc' | 'price-desc' | 'rating')}
                className="bg-transparent text-zinc-200 focus:outline-none cursor-pointer font-semibold text-xs pr-1"
                aria-label="Ordenar produtos"
              >
                <option value="relevance" className="bg-zinc-900 text-white">Mais Recentes (Últimos Drops)</option>
                <option value="price-asc" className="bg-zinc-900 text-white">Menor Preço</option>
                <option value="price-desc" className="bg-zinc-900 text-white">Maior Preço</option>
                <option value="rating" className="bg-zinc-900 text-white">Melhor Avaliados</option>
              </select>
            </div>
          </div>
        </motion.div>

        {/* Brand Filter Banner */}
        {brandFilter && (
          <div className="flex items-center justify-between bg-red-950/40 border border-red-800/60 rounded-xl px-3 sm:px-4 py-2 mt-4 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[#E50914] font-black uppercase font-oswald tracking-wider">MARCA SELECIONADA:</span>
              <span className="text-white font-black uppercase bg-black/60 px-2.5 py-0.5 rounded border border-zinc-800">{brandFilter}</span>
              <span className="text-zinc-400 font-mono text-[11px]">({filteredProducts.length} peças disponíveis)</span>
            </div>
            {onClearBrandFilter && (
              <button
                onClick={onClearBrandFilter}
                className="text-xs text-red-400 hover:text-white underline cursor-pointer font-bold shrink-0 ml-3"
              >
                Ver Todas as Marcas
              </button>
            )}
          </div>
        )}

        {/* Product Grid: 2-column mobile and 3/4 desktop */}
        <div className="pt-6 sm:pt-8">
          {(isLoadingCatalog || isLoadingFirestore) && catalogSourceProducts.length === 0 ? (
            <div className="space-y-4">
              <div className="flex items-center justify-center gap-2.5 text-xs font-bold uppercase tracking-widest text-zinc-400">
                <span className="w-2 h-2 rounded-full bg-[#E50914] animate-ping" />
                <span>Carregando catálogo...</span>
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-6">
                {Array.from({ length: 8 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="bg-[#121212] border border-[#222222] rounded-xl h-80 animate-pulse"
                  />
                ))}
              </div>
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="py-16 text-center space-y-3 bg-[#111111] rounded-xl border border-dashed border-zinc-800 p-8">
              <p className="text-base font-bold text-white">
                {brandFilter
                  ? `Nenhum produto disponível para "${brandFilter}" nesta categoria no momento.`
                  : 'Nenhum produto nesta categoria no momento.'}
              </p>
              <div className="flex items-center justify-center gap-3 flex-wrap">
                {brandFilter && onClearBrandFilter && (
                  <button
                    onClick={() => {
                      onClearBrandFilter();
                      onSelectCategory('all');
                    }}
                    className="px-5 py-2 bg-[#E50914] text-white text-xs font-bold rounded-lg uppercase tracking-wider cursor-pointer"
                  >
                    Ver Todos os Drops
                  </button>
                )}
                {(!brandFilter || activeCategory !== 'all') && (
                  <button
                    onClick={() => {
                      if (!brandFilter) onClearBrandFilter?.();
                      onSelectCategory('all');
                    }}
                    className="px-5 py-2 bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-bold rounded-lg uppercase tracking-wider cursor-pointer"
                  >
                    {brandFilter ? `Ver Todas as Peças da ${brandFilter}` : 'Ver Todos os Drops'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-6">
                {displayedProducts.map((product, idx) => (
                  <motion.div
                    key={product.id}
                    initial={{ opacity: 0, y: 25 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true, margin: '-40px' }}
                    transition={{
                      duration: 0.45,
                      delay: (idx % 4) * 0.06,
                      ease: [0.22, 1, 0.36, 1],
                    }}
                  >
                    <ProductCard
                      product={product}
                      isFavorited={favorites.includes(product.id)}
                      priority={idx < 4}
                      onToggleFavorite={onToggleFavorite}
                      onOpenDetails={onOpenProduct}
                      onQuickAdd={onQuickAdd}
                    />
                  </motion.div>
                ))}
              </div>

              {/* Streetwear "CARREGAR MAIS DROPS ↓" Button */}
              {visibleCount < filteredProducts.length && (
                <div className="mt-10 sm:mt-12 flex flex-col items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((prev) => prev + 12)}
                    className="group relative inline-flex items-center justify-center gap-2 sm:gap-3 px-6 sm:px-10 py-3.5 sm:py-4 bg-zinc-950 hover:bg-[#E50914] text-white font-black text-xs sm:text-base tracking-widest uppercase rounded-xl border-2 border-zinc-700 hover:border-[#E50914] shadow-2xl hover:shadow-[0_0_35px_rgba(229,9,20,0.5)] transition-all duration-300 transform hover:-translate-y-1 active:translate-y-0 active:scale-95 cursor-pointer max-w-full"
                  >
                    <span>CARREGAR MAIS DROPS</span>
                    <span className="inline-block transform group-hover:translate-y-1 transition-transform duration-200 text-base sm:text-lg font-black text-[#E50914] group-hover:text-white">
                      ↓
                    </span>
                  </button>

                  <div className="flex items-center gap-2 text-xs text-zinc-500 font-mono tracking-wider">
                    <span>MOSTRANDO</span>
                    <span className="font-bold text-zinc-300 font-mono">{displayedProducts.length}</span>
                    <span>DE</span>
                    <span className="font-bold text-zinc-300 font-mono">{filteredProducts.length}</span>
                    <span>DROPS</span>
                  </div>
                </div>
              )}

              {/* All drops loaded indicator */}
              {visibleCount >= filteredProducts.length && filteredProducts.length > 12 && (
                <div className="mt-12 flex items-center justify-center">
                  <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-zinc-950/80 border border-zinc-800 text-[11px] font-mono font-bold text-zinc-400 tracking-wider">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#E50914]"></span>
                    <span>TODOS OS {filteredProducts.length} DROPS DISPONÍVEIS CARREGADOS</span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

      </div>
    </section>
  );
}

export default CatalogSection;
