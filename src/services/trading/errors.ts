export class TradeError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}
