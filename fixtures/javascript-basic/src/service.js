import { circleArea, squareArea, TAX_FACTOR } from './math.js';

export class PricingService {
  constructor(factor) {
    this.factor = factor;
  }

  buildQuote(radius) {
    const exact = circleArea(radius);
    const coarse = squareArea(radius);
    return (exact + coarse) * this.factor * TAX_FACTOR;
  }
}

export function summarize(quote) {
  return quote > 0 ? 'positive' : 'zero';
}
