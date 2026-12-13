export function isComingSoon(product) {
  if (!product) return false;
  if (product.coming_soon === true || product.coming_soon === 1 || product.coming_soon === '1') return true;
  if (product.coming_soon === false || product.coming_soon === 0 || product.coming_soon === '0') return false;
  const price = Number(product.price);
  const noPrice = !Number.isFinite(price) || price <= 0;
  const outOfStock = product.in_stock === false || product.in_stock === 0;
  return outOfStock && noPrice;
}
