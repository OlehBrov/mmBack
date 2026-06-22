/**
 * Знаходить товари з product_left > 0 але без активних лотів
 * і створює для них коригувальний лот.
 * Запуск: node scripts/fix-orphaned-product-lots.js
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const orphaned = await prisma.$queryRaw`
    SELECT p.id, p.barcode, p.product_name, p.product_left, p.sale_id
    FROM Products p
    LEFT JOIN LoadProducts l ON l.product_id = p.id AND l.lotIsActive = 1
    WHERE p.product_left > 0
    GROUP BY p.id, p.barcode, p.product_name, p.product_left, p.sale_id
    HAVING COUNT(l.id) = 0
  `;

  if (!orphaned.length) {
    console.log('Orphaned products not found. Nothing to fix.');
    return;
  }

  console.log(`Found ${orphaned.length} orphaned product(s):`);
  orphaned.forEach((p) =>
    console.log(`  [${p.id}] ${p.product_name} (${p.barcode}) — product_left: ${p.product_left}`),
  );

  const now = new Date();

  await prisma.$transaction(async (tx) => {
    for (const product of orphaned) {
      const qty = Number(product.product_left);
      const saleId = Number(product.sale_id ?? 0);

      const lot = await tx.loadProducts.create({
        data: {
          product_id: product.id,
          load_date: now,
          load_date_time: now,
          load_quantity: qty,
          products_left: qty,
          lotIsActive: true,
          sale_id: saleId,
        },
      });

      await tx.products.update({
        where: { id: product.id },
        data: { product_lot: lot.id },
      });

      console.log(`  Fixed [${product.id}] ${product.barcode} → created lot #${lot.id} (qty: ${qty})`);
    }
  });

  console.log('Done.');
}

main().catch(console.error).finally(() => prisma.$disconnect());
