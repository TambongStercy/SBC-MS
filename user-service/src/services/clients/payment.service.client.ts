import axios from 'axios';
import { currentClientSource } from '../../utils/request-client';
import config from '../../config';
import logger from '../../utils/logger';
import { AxiosInstance } from 'axios';
import { AppError } from '../../utils/errors';

/** Admin filters forwarded to payment-service's internal stats (country = the member's, dates on createdAt). */
export interface AdminStatsParams { country?: string; from?: Date; to?: Date }
function statsParams(f: AdminStatsParams): Record<string, string> {
    const p: Record<string, string> = {};
    if (f.country) p.country = f.country;
    if (f.from) p.from = f.from.toISOString();
    if (f.to) p.to = f.to.toISOString();
    return p;
}

const log = logger.getLogger('PaymentServiceClient');

// Define payload for creating an intent
interface CreateIntentPayload {
    userId: string;
    amount: number;
    currency: string;
    paymentType: string; // e.g., 'SUBSCRIPTION'
    metadata?: Record<string, any>; // e.g., { planId: '...', userId: '...' }
}

interface InternalTransactionPayload {
    userId: string;
    amount: number;
    currency: string;
    description: string;
    metadata?: Record<string, any>;
}

// Payload for activation balance transactions
interface ActivationTransactionPayload {
    userId: string;
    type: 'activation_transfer_in' | 'activation_transfer_out' | 'sponsor_activation'
        | 'advertising_earnings' | 'advertising_transfer_out'
        | 'event_organizer_earnings' | 'event_organizer_transfer_out'
        | 'invest_transfer_out';
    amount: number;
    description: string;
    metadata?: Record<string, any>;
    recipientId?: string;
    ipAddress?: string;
}

interface ActivationTransactionResponseData {
    transactionId: string;
    status: string;
}

// Define expected successful response data from payment service
interface PaymentIntentData {
    sessionId: string;
    paymentPageUrl?: string;
    clientSecret?: string;
    paymentIntentId?: string;
}

interface InternalTransactionResponseData {
    transactionId: string;
    status: string;
}

// Define the full response structure
interface PaymentIntentResponse {
    success: boolean;
    data?: PaymentIntentData;
    message?: string;
}

interface CountResponse {
    success: boolean;
    data?: { count: number };
    message?: string;
}

// Define response for methods returning a single numeric value (e.g., total revenue)
interface ValueResponse {
    success: boolean;
    data?: number;
    message?: string;
}

// Define response for methods returning an array (e.g., monthly data)
interface ArrayResponse<T = any> { // Default to any if structure unknown
    success: boolean;
    data?: T[];
    message?: string;
}

interface RecentTransaction {
    _id: string;
    transactionId: string;
    userId: string; // Might need user details populated depending on requirements
    type: string; // TransactionType enum
    amount: number;
    currency: string; // Currency enum
    status: string; // TransactionStatus enum
    description: string;
    createdAt: string; // Date string
    // Add other fields as needed by the dashboard UI
}

interface RecentTransactionsResponse {
    success: boolean;
    data?: RecentTransaction[];
    message?: string;
}

interface PaymentServiceResponse<T> {
    success: boolean;
    data?: T;
    message?: string;
}

interface ApiResponse<T> {
    success: boolean;
    data: T;
    message?: string;
}

interface TotalTransactionsResponseData {
    totalTransactionCount: number; // Assuming this is the key name
}

interface MonthlyRevenueResponseData {
    month: string;
    totalAmount: number;
}

interface ActivityOverviewResponseData {
    month: string;
    deposits: number;
    withdrawals: number;
    payments: number;
}

interface TransactionRecoveryResult {
    restoredCount: number;
    message: string;
}

interface UserRecoveryStats {
    totalRecoverable: number;
    totalAmount: number;
    byProvider: Record<string, number>;
}

class PaymentServiceClient {
    private apiClient: AxiosInstance;
    private log = logger.getLogger('PaymentServiceClient');

    constructor() {
        this.apiClient = axios.create({
            baseURL: config.services.paymentService,
            timeout: 15000, // Increased timeout to 15 seconds
            headers: {
                'Content-Type': 'application/json',
                'X-Internal-Service': 'user-service',
                'Authorization': `Bearer ${config.services.serviceSecret}` // Your internal service token
            },
        });
        this.log.info(`Payment service client initialized. Base URL: ${config.services.paymentService}`);
    }

    /**
     * Security plan Phase 11: unfinished payments per Douala day and country
     * (payment-service computes, user-service stores them in activity_days).
     * Null when payment-service does not answer.
     */
    async getActivityPayments(from: string, to: string): Promise<{ rows: { day: string; country: string; failed: number; waiting: number; abandoned: number; groups: Record<string, number> }[] } | null> {
        try {
            const { data } = await this.apiClient.get('/internal/activity/payments', { params: { from, to }, timeout: 20000 });
            return data?.success ? data.data : null;
        } catch (error: any) {
            this.log.warn(`Activity payments lookup failed: ${error?.message ?? error}`);
            return null;
        }
    }

    /**
     * Calls the payment service to create a new payment intent.
     */
    async createIntent(payload: CreateIntentPayload): Promise<PaymentIntentData> {
        const url = '/payments/intents'; // Target the /payments endpoint
        // Phase 10 web/app split: where the member asked from (reporting only).
        const clientSource = currentClientSource();
        if (clientSource && !payload.metadata?.clientSource) payload = { ...payload, metadata: { ...(payload.metadata || {}), clientSource } };
        this.log.info(`Sending create payment intent request to ${this.apiClient.defaults.baseURL}${url} for user ${payload.userId}`);
        this.log.debug('Create intent payload:', payload);
        try {
            const response = await this.apiClient.post<PaymentServiceResponse<PaymentIntentData>>(url, payload);
            if (response.status === 201 && response.data?.success && response.data.data?.sessionId) {
                this.log.info('Payment intent created successfully.', { sessionId: response.data.data.sessionId });
                return response.data.data; // Return only the nested data object
            } else {
                this.log.warn('Payment service responded with failure or unexpected structure for create intent.', {
                    status: response.status,
                    responseData: response.data
                });
                throw new Error(response.data?.message || 'Failed to create payment intent via payment service');
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service ${url}: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error('Payment Service Error Response (createIntent):', { status: error.response?.status, data: error.response?.data });
                throw new Error(error.response?.data?.message || 'Payment service communication error (createIntent)');
            }
            throw new Error('Payment service communication error (createIntent)');
        }
    }

    /**
     * Records an internal deposit transaction via the payment service.
     * Used for commission payouts, refunds, etc.
     */
    async recordInternalDeposit(payload: InternalTransactionPayload): Promise<InternalTransactionResponseData> {
        const url = '/internal/deposit'; // Target the /internal endpoint
        this.log.info(`Sending record internal deposit request to ${this.apiClient.defaults.baseURL}${url} for user ${payload.userId}`);
        this.log.debug('Record internal deposit payload:', payload);
        try {
            const response = await this.apiClient.post<PaymentServiceResponse<InternalTransactionResponseData>>(url, payload);
            if (response.status === 201 && response.data?.success && response.data.data?.transactionId) {
                this.log.info('Internal deposit recorded successfully.', { transactionId: response.data.data.transactionId });
                return response.data.data;
            } else {
                this.log.warn('Payment service responded with failure or unexpected structure for record internal deposit.', {
                    status: response.status,
                    responseData: response.data
                });
                throw new Error(response.data?.message || 'Failed to record internal deposit via payment service');
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service ${url}: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error('Payment Service Error Response (recordInternalDeposit):', { status: error.response?.status, data: error.response?.data });
                throw new Error(error.response?.data?.message || 'Payment service communication error (recordInternalDeposit)');
            }
            throw new Error('Payment service communication error (recordInternalDeposit)');
        }
    }

    /**
     * Fetches the total number of transactions from the payment service.
     * Calls endpoint: GET /api/internal/stats/transactions
     */
    async getTotalTransactions(filters: AdminStatsParams = {}): Promise<number> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/transactions`);
        try {
            // Expect ApiResponse with data: { totalTransactionCount: number }
            const response = await this.apiClient.get<ApiResponse<number>>('/internal/stats/transactions', { params: statsParams(filters) });
            if (response.data.success && typeof response.data.data === 'number') {
                this.log.info(`Successfully fetched total transactions: ${response.data.data}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for total transactions. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/transactions: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve total transactions from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve total transactions from payment service.`, 500);
        }
    }

    /**
     * Fetches the most recent transactions.
     * Assumes endpoint: GET /api/transactions/recent?limit={limit}
     */
    async getRecentTransactions(limit: number = 5): Promise<RecentTransaction[]> {
        const url = `/transactions/recent?limit=${limit}`;
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}${url}`);
        try {
            const response = await this.apiClient.get<RecentTransactionsResponse>(url);
            if (response.status === 200 && response.data?.success && Array.isArray(response.data.data)) {
                this.log.info(`Successfully fetched ${response.data.data.length} recent transactions.`);
                return response.data.data;
            } else {
                this.log.warn('Payment service responded with failure or unexpected structure for recent transactions.', {
                    status: response.status,
                    responseData: response.data
                });
                return []; // Return empty array on API error/unexpected response
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service ${url}: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error('Payment Service Error Response (getRecentTransactions):', { status: error.response?.status, data: error.response?.data });
            }
            return []; // Return empty array on communication error
        }
    }

    /**
     * Fetches the total withdrawals amount from the payment service.
     * Calls endpoint: GET /api/internal/stats/total-withdrawals
     */
    async getTotalWithdrawals(filters: AdminStatsParams = {}): Promise<number> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/total-withdrawals`);
        try {
            // Expect ApiResponse with data: number
            const response = await this.apiClient.get<ApiResponse<number>>('/internal/stats/total-withdrawals', { params: statsParams(filters) });
            if (response.data.success && typeof response.data.data === 'number') {
                this.log.info(`Successfully fetched total withdrawals: ${response.data.data}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for total withdrawals. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/total-withdrawals: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve total withdrawals from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve total withdrawals from payment service.`, 500);
        }
    }

    /**
     * Fetches the total deposits amount from the payment service.
     * Calls endpoint: GET /api/internal/stats/total-deposits
     */
    async getTotalDepositsAmount(filters: AdminStatsParams = {}): Promise<number> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/total-deposits`);
        try {
            // Expect ApiResponse with data: number
            const response = await this.apiClient.get<ApiResponse<number>>('/internal/stats/total-deposits', { params: statsParams(filters) });
            if (response.data.success && typeof response.data.data === 'number') {
                this.log.info(`Successfully fetched total deposits: ${response.data.data}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for total deposits. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/total-deposits: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve total deposits from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve total deposits from payment service.`, 500);
        }
    }

    /**
     * Fetches the total revenue amount from the payment service.
     * Calls endpoint: GET /api/internal/stats/total-revenue
     */
    async getTotalRevenue(filters: AdminStatsParams = {}): Promise<number> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/total-revenue`);
        try {
            // Expect ApiResponse with data: number
            const response = await this.apiClient.get<ApiResponse<number>>('/internal/stats/total-revenue', { params: statsParams(filters) });
            if (response.data.success && typeof response.data.data === 'number') {
                this.log.info(`Successfully fetched total revenue: ${response.data.data}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for total revenue. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/total-revenue: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve total revenue from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve total revenue from payment service.`, 500);
        }
    }

    /**
     * Fetches monthly revenue data from the payment service.
     * Calls endpoint: GET /api/internal/stats/monthly-revenue
     */
    async getMonthlyRevenue(filters: AdminStatsParams = {}): Promise<MonthlyRevenueResponseData[]> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/monthly-revenue`);
        try {
            // Expect ApiResponse with data: MonthlyRevenueResponseData[]
            const response = await this.apiClient.get<ApiResponse<MonthlyRevenueResponseData[]>>('/internal/stats/monthly-revenue', { params: statsParams(filters) });
            if (response.data.success && Array.isArray(response.data.data)) {
                this.log.info(`Successfully fetched monthly revenue data. Count: ${response.data.data.length}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for monthly revenue. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/monthly-revenue: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve monthly revenue from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve monthly revenue from payment service.`, 500);
        }
    }

    /**
     * Fetches activity overview data from the payment service.
     * Calls endpoint: GET /api/internal/stats/activity-overview
     */
    async getActivityOverview(filters: AdminStatsParams = {}): Promise<ActivityOverviewResponseData[]> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/activity-overview`);
        try {
            // Expect ApiResponse with data: ActivityOverviewResponseData[]
            const response = await this.apiClient.get<ApiResponse<ActivityOverviewResponseData[]>>('/internal/stats/activity-overview', { params: statsParams(filters) });
            if (response.data.success && Array.isArray(response.data.data)) {
                this.log.info(`Successfully fetched activity overview data. Count: ${response.data.data.length}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for activity overview. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/activity-overview: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve activity overview from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve activity overview from payment service.`, 500);
        }
    }

    /**
     * Fetches the total withdrawal amount for a specific user from the payment service.
     * Calls endpoint: GET /api/internal/stats/user/:userId/total-withdrawals
     * @param userId The ID of the user.
     * @returns The total withdrawal amount (positive number). Returns 0 on error.
     */
    async getUserTotalWithdrawals(userId: string): Promise<number> {
        const url = `/internal/stats/user/${userId}/total-withdrawals`;
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}${url}`);
        try {
            const response = await this.apiClient.get<ApiResponse<{ value: number }>>(url); // Assuming same ValueResponse structure

            if (response.status === 200 && response.data?.success && typeof response.data.data?.value === 'number') {
                this.log.info(`Successfully fetched total withdrawals for user ${userId}: ${response.data.data.value}`);
                return response.data.data.value;
            } else {
                this.log.warn(`Payment service responded with failure or unexpected structure for user total withdrawals (${userId}).`, {
                    status: response.status,
                    responseData: response.data?.data?.value
                });
                return 0; // Return 0 on API error/unexpected response
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service ${url} for user ${userId}: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error(`Payment Service Error Response (getUserTotalWithdrawals User: ${userId}):`, { status: error.response?.status, data: error.response?.data });
            }
            return 0; // Return 0 on communication error
        }
    }

    /**
     * Check whether the user has a pending withdrawal in payment-service.
     * Used to gate activation balance transfers — a pending withdrawal means
     * the main wallet figure is misleading (debit-on-success), so allowing
     * transfers risks the over-credit cascade seen with mrdigit237@gmail.com.
     * Returns false on communication error (fail-open — better to allow the
     * transfer than block legitimate users when payment-service is down).
     * Calls endpoint: GET /api/internal/user/:userId/has-pending-withdrawal
     */
    async hasUserPendingWithdrawal(userId: string): Promise<boolean> {
        const url = `/internal/user/${userId}/has-pending-withdrawal`;
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}${url}`);
        try {
            const response = await this.apiClient.get<ApiResponse<{ userId: string; hasPending: boolean }>>(url);

            if (response.status === 200 && response.data?.success && typeof response.data.data?.hasPending === 'boolean') {
                this.log.info(`User ${userId} hasPendingWithdrawal=${response.data.data.hasPending}`);
                return response.data.data.hasPending;
            }
            this.log.warn(`Payment service unexpected response shape for hasUserPendingWithdrawal (user ${userId}); failing open`, {
                status: response.status,
                responseData: response.data,
            });
            return false;
        } catch (error: any) {
            this.log.error(`Error calling payment service ${url} for user ${userId}: ${error.message}; failing open`);
            return false;
        }
    }

    /**
     * Mark a transaction as RECONCILED with audit metadata. Used by the admin-driven
     * cancelActivationTransfer flow to mark the original activation_transfer_in
     * after its balances have been reversed.
     * Calls endpoint: POST /api/internal/transactions/:transactionId/mark-reconciled
     */
    async markTransactionReconciled(
        transactionId: string,
        payload: {
            reason: string;
            reversedByTransactionId?: string;
            reconciledBy?: string;
        },
    ): Promise<{ amount: number; userId: string; type: string } | null> {
        const url = `/internal/transactions/${transactionId}/mark-reconciled`;
        try {
            const response = await this.apiClient.post<ApiResponse<{ amount: number; userId: string; type: string }>>(url, payload);
            if (response.status === 200 && response.data?.success && response.data.data) {
                this.log.info(`Transaction ${transactionId} marked reconciled (amount=${response.data.data.amount})`);
                return response.data.data;
            }
            this.log.warn(`Unexpected response shape from mark-reconciled for tx ${transactionId}`, { status: response.status });
            return null;
        } catch (error: any) {
            this.log.error(`Error calling ${url} for tx ${transactionId}: ${error.message}`);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(error.response.data?.message || 'Failed to mark transaction reconciled', error.response.status);
            }
            throw new AppError('Failed to communicate with payment service for mark-reconciled.', 503);
        }
    }

    // This method is called by settings-service to get admin balance from payment-service.
    async getAdminBalance(): Promise<number> {
        this.log.info(`Sending request to ${this.apiClient.defaults.baseURL}/internal/stats/admin-balance`);
        try {
            // Expect ApiResponse with data: number
            const response = await this.apiClient.get<ApiResponse<number>>('/internal/stats/admin-balance');
            if (response.data.success && typeof response.data.data === 'number') {
                this.log.info(`Successfully fetched admin balance: ${response.data.data}`);
                return response.data.data;
            } else {
                const errMsg = response.data.message || `Payment service responded with failure or unexpected structure for admin balance. Data: ${JSON.stringify(response.data.data)}`;
                this.log.warn(errMsg);
                throw new AppError(errMsg, response.status);
            }
        } catch (error: any) {
            this.log.error(`Error calling payment service /internal/stats/admin-balance: ${error.message}`, error);
            if (axios.isAxiosError(error) && error.response) {
                throw new AppError(`Failed to retrieve admin balance from payment service. Status: ${error.response.status}, Message: ${error.response.data?.message || 'Unknown error'}`, error.response.status);
            }
            throw new AppError(`Failed to retrieve admin balance from payment service.`, 500);
        }
    }

    /**
     * Process user registration to restore recoverable transactions
     */
    async processUserRegistrationForRecovery(
        userId: string, 
        email?: string, 
        phoneNumber?: string
    ): Promise<TransactionRecoveryResult> {
        try {
            this.log.info(`Requesting transaction recovery for user: ${userId}`);
            
            const response = await this.apiClient.post<ApiResponse<TransactionRecoveryResult>>('/internal/recovery/process-user-registration', {
                userId,
                email,
                phoneNumber
            });

            if (response.data.success && response.data.data) {
                this.log.info(`Transaction recovery completed for user ${userId}: ${response.data.data.restoredCount} transactions restored`);
                return response.data.data;
            } else {
                this.log.warn(`Transaction recovery failed for user ${userId}: ${response.data.message}`);
                return {
                    restoredCount: 0,
                    message: response.data.message || 'Recovery failed'
                };
            }
        } catch (error: any) {
            this.log.error(`Error during transaction recovery for user ${userId}:`, error);
            
            // Don't throw error to avoid breaking user registration if recovery fails
            return {
                restoredCount: 0,
                message: 'Recovery service unavailable'
            };
        }
    }

    /**
     * Get recovery statistics for a user
     */
    async getUserRecoveryStats(email?: string, phoneNumber?: string): Promise<UserRecoveryStats> {
        try {
            const response = await this.apiClient.get<ApiResponse<UserRecoveryStats>>('/internal/recovery/user-stats', {
                params: { email, phoneNumber }
            });

            if (response.data.success && response.data.data) {
                return response.data.data;
            } else {
                return {
                    totalRecoverable: 0,
                    totalAmount: 0,
                    byProvider: {}
                };
            }
        } catch (error: any) {
            this.log.error(`Error getting user recovery stats:`, error);
            return {
                totalRecoverable: 0,
                totalAmount: 0,
                byProvider: {}
            };
        }
    }

    /**
     * Check if user has any pending transactions that would block currency conversion
     * @param userId The ID of the user to check
     * @returns True if user has pending transactions, false otherwise
     */
    async hasPendingTransactions(userId: string): Promise<boolean> {
        const url = `/internal/user/${userId}/has-pending-transactions`;
        this.log.info(`Checking for pending transactions for user ${userId}`);
        try {
            const response = await this.apiClient.get<ApiResponse<{ hasPending: boolean }>>(url);

            if (response.status === 200 && response.data?.success) {
                const hasPending = response.data.data?.hasPending || false;
                this.log.info(`User ${userId} pending transactions check: ${hasPending}`);
                return hasPending;
            } else {
                this.log.warn(`Payment service responded with failure for pending transactions check (${userId}).`, {
                    status: response.status,
                    responseData: response.data
                });
                // Fail closed: an unanswered check must not let a conversion spend money in flight.
                return true;
            }
        } catch (error: any) {
            this.log.error(`Error checking pending transactions for user ${userId}: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error(`Payment Service Error Response (hasPendingTransactions User: ${userId}):`, {
                    status: error.response?.status,
                    data: error.response?.data
                });
            }
            // Fail closed: an unanswered check must not let a conversion spend money in flight.
            return true;
        }
    }
    /**
     * Create a conversion transaction record
     */
    async createConversionTransaction(
        userId: string,
        fromAmount: number,
        fromCurrency: string,
        toAmount: number,
        toCurrency: string,
        conversionRate: number,
        ipAddress?: string
    ): Promise<{ transactionId: string }> {
        const url = '/internal/conversion';
        this.log.info(`Creating conversion transaction: ${fromAmount} ${fromCurrency} -> ${toAmount} ${toCurrency} for user ${userId}`);
        this.log.info(`Payment service base URL: ${this.apiClient.defaults.baseURL}`);
        this.log.info(`Full request URL: ${this.apiClient.defaults.baseURL}${url}`);

        try {
            const payload = {
                userId,
                fromAmount,
                fromCurrency,
                toAmount,
                toCurrency,
                conversionRate,
                ipAddress
            };

            this.log.info('Request payload:', payload);
            this.log.info('Request headers:', this.apiClient.defaults.headers);

            const response = await this.apiClient.post<PaymentServiceResponse<{ transactionId: string }>>(url, payload);

            this.log.info('Response received:', {
                status: response.status,
                data: response.data
            });

            if (response.status === 201 && response.data?.success && response.data.data?.transactionId) {
                this.log.info('Conversion transaction created successfully.', { transactionId: response.data.data.transactionId });
                return response.data.data;
            } else {
                this.log.warn('Payment service responded with failure for conversion transaction.', {
                    status: response.status,
                    responseData: response.data
                });
                throw new Error(response.data?.message || 'Failed to create conversion transaction');
            }
        } catch (error: any) {
            this.log.error(`Error creating conversion transaction: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error('Payment Service Error Response (createConversionTransaction):', {
                    status: error.response?.status,
                    data: error.response?.data,
                    config: {
                        url: error.config?.url,
                        method: error.config?.method,
                        baseURL: error.config?.baseURL
                    }
                });
                throw new Error(error.response?.data?.message || 'Payment service communication error (createConversionTransaction)');
            }
            throw new Error('Payment service communication error (createConversionTransaction)');
        }
    }

    /**
     * Records an activation balance transaction via the payment service.
     * Used for activation balance transfers (in/out) and sponsored activations.
     * @param payload The activation transaction details
     * @returns Transaction ID and status
     */
    async recordActivationTransaction(payload: ActivationTransactionPayload): Promise<ActivationTransactionResponseData> {
        const url = '/internal/activation-transaction';
        this.log.info(`Recording activation transaction for user ${payload.userId}, type: ${payload.type}, amount: ${payload.amount}`);

        try {
            const response = await this.apiClient.post<PaymentServiceResponse<ActivationTransactionResponseData>>(url, payload);

            if (response.status === 201 && response.data?.success && response.data.data?.transactionId) {
                this.log.info('Activation transaction recorded successfully.', { transactionId: response.data.data.transactionId });
                return response.data.data;
            } else {
                this.log.warn('Payment service responded with failure for activation transaction.', {
                    status: response.status,
                    responseData: response.data
                });
                throw new Error(response.data?.message || 'Failed to record activation transaction');
            }
        } catch (error: any) {
            this.log.error(`Error recording activation transaction: ${error.message}`);
            if (axios.isAxiosError(error)) {
                this.log.error('Payment Service Error Response (recordActivationTransaction):', {
                    status: error.response?.status,
                    data: error.response?.data
                });
                throw new Error(error.response?.data?.message || 'Payment service communication error (recordActivationTransaction)');
            }
            throw new Error('Payment service communication error (recordActivationTransaction)');
        }
    }

    /**
     * Records an admin balance adjustment as a transaction (record only: the
     * balance itself is moved by user-service, ledger reference = `reference`).
     * Idempotent on `reference` on the payment-service side.
     */
    async recordAdjustmentTransaction(payload: {
        userId: string; amount: number; reason: string; adminId: string; reference: string; status: 'pending' | 'completed' | 'failed';
        /** which balance was adjusted (default main) */
        balance?: 'main' | 'activation';
    }): Promise<{ transactionId: string }> {
        const response = await this.apiClient.post<PaymentServiceResponse<{ transactionId: string }>>('/internal/adjustment-transaction', payload);
        if (!response.data?.success || !response.data.data?.transactionId) {
            throw new Error(response.data?.message || 'Failed to record adjustment transaction');
        }
        return response.data.data;
    }

    /**
     * Claims a member's transfer to the activation balance before reversing it (one conditional
     * write in payment-service: this member's, completed, not yet reversed, amount ≤ the
     * transfer). Refusals keep payment-service's status and French message; unreachable → 503.
     */
    async claimActivationReversal(transactionId: string, payload: { userId: string; amount: number; reason: string; by: string; reference: string }): Promise<{ amount: number }> {
        try {
            const r = await this.apiClient.post<PaymentServiceResponse<{ amount: number }>>(`/internal/transactions/${encodeURIComponent(transactionId)}/claim-activation-reversal`, payload);
            return r.data.data as { amount: number };
        } catch (e: any) {
            const status = e?.response?.status;
            if (status && status < 500) throw new AppError(e.response?.data?.message || 'Transaction non annulable.', status);
            throw new AppError('Le service de paiement ne répond pas : rien n’a été modifié. Réessayez.', 503);
        }
    }

    async releaseActivationReversal(transactionId: string, reference: string, why: string): Promise<void> {
        await this.apiClient.post(`/internal/transactions/${encodeURIComponent(transactionId)}/release-activation-reversal`, { reference, why });
    }
}

export const paymentService = new PaymentServiceClient(); 