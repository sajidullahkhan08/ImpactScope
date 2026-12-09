import { PricingService, summarize } from './service.js';

function main() {
  const service = new PricingService(1.5);
  const quote = service.buildQuote(2);
  console.log(summarize(quote));
}

main();
