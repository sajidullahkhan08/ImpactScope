import { Invoice } from './models';

export function subtotal(invoice: Invoice): number {
  return invoice.amount;
}

export function tax(invoice: Invoice, rate: number): number {
  const base = subtotal(invoice);
  return base * rate;
}

export function total(invoice: Invoice, rate: number): number {
  const base = subtotal(invoice);
  const levy = tax(invoice, rate);
  return base + levy;
}
