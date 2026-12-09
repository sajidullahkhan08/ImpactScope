export interface Invoice {
  id: string;
  amount: number;
}

export class Customer {
  constructor(
    public readonly id: string,
    public readonly name: string
  ) {}

  describe(): string {
    return `${this.id}: ${this.name}`;
  }
}
