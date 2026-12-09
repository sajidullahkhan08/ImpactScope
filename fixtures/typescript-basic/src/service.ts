import { Invoice } from './models';
import { total } from './pricing';

export class InvoiceService {
  constructor(private readonly taxRate: number) {}

  calculate(invoice: Invoice): number {
    return total(invoice, this.taxRate);
  }

  summarize(invoice: Invoice): string {
    return `Invoice ${invoice.id}: ${this.calculate(invoice)}`;
  }
}
