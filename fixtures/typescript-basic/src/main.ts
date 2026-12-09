import { Invoice } from './models';
import { InvoiceService } from './service';

const service = new InvoiceService(0.2);
const invoice: Invoice = { id: 'A-1', amount: 100 };

export function main(): string {
  return service.summarize(invoice);
}

console.log(main());
