// Domain types. All money is stored as integer minor units (pesewas for GHS).
// Commission rates are stored in basis points (1000 = 10.00%).

export type Role = "buyer" | "seller" | "admin";
export type AccountStatus = "active" | "suspended";

export interface Doc {
  id: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface User extends Doc {
  email: string; // lowercased, unique
  name: string;
  phone?: string;
  passwordHash: string;
  role: Role; // authoritative role; only ever changed server-side by admins
  status: AccountStatus;
  emailVerified: boolean;
  tokenVersion: number; // bump to invalidate all sessions
}

export type SellerStatus = "pending" | "approved" | "rejected" | "suspended";

export interface SellerProfile extends Doc {
  userId: string; // unique
  storeName: string;
  slug: string; // unique
  description: string;
  profileImageKey?: string;
  verification: { idType: string; idNumberLast4: string; notes?: string };
  status: SellerStatus;
  commissionBps?: number; // optional seller-specific override
  ratingAvg: number;
  ratingCount: number;
  payoutAccounts: PayoutAccount[];
}

export interface PayoutAccount {
  id: string;
  kind: "mobile_money" | "bank";
  provider: string; // MTN, Telecel, AirtelTigo, bank name
  accountName: string;
  accountNumber: string;
  approved: boolean; // admin-approved before payouts
}

export interface Category extends Doc {
  name: string;
  slug: string;
  commissionBps?: number; // optional category override
  sortOrder: number;
}

export type ProductStatus = "draft" | "pending" | "approved" | "rejected" | "removed";

export interface Product extends Doc {
  sellerId: string | null; // seller_profile id; null => owned by the platform (no commission)
  title: string;
  slug: string;
  description: string;
  categoryId: string;
  priceMinor: number; // 0 => free
  currency: "GHS";
  thumbnailKey?: string;
  galleryKeys: string[];
  fileKey: string; // PRIVATE storage key; never serialised to clients
  fileName: string;
  fileSizeBytes: number;
  scanStatus: "unscanned" | "clean" | "infected";
  version: string;
  instructions: string;
  license: string;
  compatibility: string;
  status: ProductStatus;
  featured: boolean;
  salesCount: number;
  ratingAvg: number;
  ratingCount: number;
  rejectionReason?: string;
}

export type OrderStatus = "pending" | "paid" | "failed" | "refunded";

export interface Order extends Doc {
  reference: string; // unique, sent to the payment gateway
  buyerId: string;
  totalMinor: number;
  currency: "GHS";
  status: OrderStatus;
  paidAt?: Date;
  refundedAt?: Date;
}

export interface OrderItem extends Doc {
  orderId: string;
  buyerId: string;
  productId: string;
  productTitle: string;
  sellerId: string | null;
  priceMinor: number;
  commissionBps: number;
  commissionMinor: number;
  sellerEarningsMinor: number;
}

export type PaymentStatus = "initialized" | "success" | "failed" | "refunded";

export interface Payment extends Doc {
  orderId: string;
  provider: "paystack" | "free";
  reference: string; // unique
  amountMinor: number;
  currency: "GHS";
  status: PaymentStatus;
  channel?: string;
  gatewayTransactionId?: string;
  failureReason?: string;
}

export interface PaymentEvent extends Doc {
  eventKey: string; // unique: dedupes webhook deliveries
  provider: string;
  type: string;
  reference?: string;
  processedAt?: Date;
}

export interface Wallet extends Doc {
  sellerId: string; // unique
  availableMinor: number;
  pendingMinor: number;
  lifetimeEarningsMinor: number;
  withdrawnMinor: number;
  commissionDeductedMinor: number;
}

export type LedgerType =
  | "sale_credit"
  | "refund_reversal"
  | "withdrawal_hold"
  | "withdrawal_release"
  | "withdrawal_paid";

export interface WalletTransaction extends Doc {
  sellerId: string;
  type: LedgerType;
  amountMinor: number; // always positive; direction is implied by type
  grossMinor?: number;
  commissionMinor?: number;
  status: "pending" | "available" | "reversed" | "settled";
  availableAt?: Date;
  orderItemId?: string;
  withdrawalId?: string;
  idempotencyKey: string; // unique
}

export type WithdrawalStatus = "pending" | "approved" | "rejected" | "paid";

export interface WithdrawalRequest extends Doc {
  sellerId: string;
  amountMinor: number;
  payoutAccountId: string;
  payoutSnapshot: Omit<PayoutAccount, "id" | "approved">;
  status: WithdrawalStatus;
  reviewedBy?: string;
  reviewNote?: string;
  payoutReference?: string;
}

export interface Review extends Doc {
  productId: string;
  buyerId: string;
  orderItemId: string; // unique => one review per purchase
  rating: number; // 1..5
  body: string;
  status: "visible" | "hidden";
  sellerResponse?: string;
  reportCount: number;
}

export interface ReviewReport extends Doc {
  reviewId: string;
  reporterId: string;
  reason: string;
}

export interface Wishlist extends Doc {
  userId: string;
  productId: string;
}

export interface Notification extends Doc {
  userId: string;
  type: string;
  title: string;
  body: string;
  link?: string;
  read: boolean;
}

export interface PlatformSettings extends Doc {
  key: string; // "global"
  commissionBps: number;
  currency: "GHS";
  earningsHoldDays: number;
  minWithdrawalMinor: number;
  banners: { id: string; title: string; subtitle: string; href: string; active: boolean }[];
}

export interface AuditLog extends Doc {
  actorId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  meta?: Record<string, unknown>;
}

export type AuthTokenPurpose = "verify_email" | "reset_password";

export interface AuthToken extends Doc {
  userId: string;
  purpose: AuthTokenPurpose;
  tokenHash: string; // sha256 of the emailed token; the raw token is never stored
  expiresAt: Date;
  used: boolean; // claimed atomically with a conditional update
  usedAt?: Date;
}
