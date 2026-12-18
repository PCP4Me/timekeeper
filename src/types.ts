export interface User {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'contractor';
  active: number;
  reminders_enabled: number;
  default_pay_rate_cents?: number | null;
  reminder_time?: string | null;
  reminder_days?: string | null;
  bills_as?: string | null;
}

export interface Me {
  user: User;
  today: string;
  settings: { timezone: string; entry_window_days: number; mileage_rate_cents: number; long_timer_hours: number };
  pay_rates: { rate_cents: number; effective_from: string; client_name: string; engagement_name: string | null }[];
  calendar_enabled: boolean;
  /** Set when an admin is looking at the app as this person (read-only). */
  viewed_by: string | null;
}

export interface Client {
  id: number;
  name: string;
  active: number;
  bill_rate_cents?: number;
  rounding_minutes?: number;
  invoice_layout?: 'combined' | 'per_engagement';
  qbo_customer_id?: string | null;
  qbo_customer_name?: string | null;
  billable?: number;
  billing_email?: string | null;
  billing_reference?: string | null;
  budget_total_cents?: number | null;
}

export interface Engagement {
  id: number;
  client_id: number;
  name: string;
  po_code: string | null;
  billing_model: 'hourly' | 'fixed_fee';
  active: number;
  bill_rate_cents?: number | null;
  rounding_minutes?: number | null;
  monthly_fee_cents?: number | null;
  target_margin_pct?: number | null;
  shadow_rate_cents?: number | null;
  budget_hours?: number | null;
  budget_cents?: number | null;
  start_date?: string | null;
  end_date?: string | null;
  fee_timing?: 'advance' | 'arrears';
  billable?: number;
  budget_total_cents?: number | null;
}

export interface WorkType {
  id: number;
  name: string;
  active: number;
  qbo_item_id?: string | null;
  qbo_item_name?: string | null;
}

export interface Task {
  id: number;
  work_type_id: number;
  name: string;
  active: number;
  billable?: number;
}

export interface TotalBudget {
  scope: 'client' | 'engagement';
  id: number;
  client_name: string;
  engagement_name: string | null;
  budget_cents: number;
  used_cents: number;
  pct: number;
}

export interface Catalog {
  clients: Client[];
  engagements: Engagement[];
  work_types: WorkType[];
  tasks: Task[];
  engagement_work_types: { engagement_id: number; work_type_id: number; bill_rate_cents?: number | null }[];
}

export interface Entry {
  id: number;
  user_id: number;
  user_name: string;
  work_date: string;
  client_id: number;
  client_name: string;
  engagement_id: number;
  engagement_name: string;
  billing_model: string;
  work_type_id: number;
  work_type_name: string;
  task_id: number;
  task_name: string;
  start_time: string | null;
  end_time: string | null;
  minutes: number;
  notes: string;
  billable: number;
  pay_rate_cents: number;
  bill_rate_cents?: number;
  bill_minutes_override?: number | null;
  is_late: number;
  from_timer: number;
  long_timer: number;
  status: 'open' | 'billed';
  source: string;
  editable: boolean;
}

export interface Timer {
  user_id: number;
  client_id: number;
  client_name: string;
  engagement_id: number;
  engagement_name: string;
  work_type_id: number;
  work_type_name: string;
  task_id: number;
  task_name: string;
  notes: string;
  started_at: string;
}

export interface Combo {
  client_id: number;
  client_name: string;
  engagement_id: number;
  engagement_name: string;
  work_type_id: number;
  work_type_name: string;
  task_id: number;
  task_name: string;
}

export interface Expense {
  id: number;
  user_id: number;
  user_name: string;
  expense_date: string;
  client_id: number;
  client_name: string;
  engagement_id: number;
  engagement_name: string;
  category: 'mileage' | 'airfare' | 'lodging' | 'meals' | 'other';
  amount_cents: number;
  miles: number | null;
  mileage_rate_cents: number | null;
  receipt_key: string | null;
  receipt_name: string | null;
  rebillable: number;
  reimbursable: number;
  notes: string;
  status: 'open' | 'billed';
}

export interface CalendarSuggestion {
  engagement_id: number;
  work_type_id: number;
  task_id: number;
  client_id: number;
  client_name: string;
  engagement_name: string;
  work_type_name: string;
  task_name: string;
  matched_by: 'series' | 'subject';
}

export interface CalendarEvent {
  id: string;
  series_id: string | null;
  subject: string;
  organizer: string | null;
  date: string;
  start_time: string;
  end_time: string;
  minutes: number;
  show_as: string;
  logged: { entry_id: number; minutes: number } | null;
  suggestion: CalendarSuggestion | null;
  domains: string[];
  client_hint: { client_id: number; client_name: string; engagement_id: number | null; domain: string } | null;
}

export interface DayStatus {
  date: string;
  writable: boolean;
  reason: string | null;
}
