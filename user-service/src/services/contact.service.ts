import { IUser } from '../database/models/user.model';
import { UserRepository } from '../database/repositories/user.repository';
import { ContactSearchFilters, ContactSearchResponse } from '../types/contact.types';
import { SubscriptionType } from '../database/models/subscription.model';
import { generateVCFFile } from '../utils/vcf.utils';
import { buildAvatarUrl } from '../utils/avatar.utils';
import { SubscriptionService } from './subscription.service';
import { UserService } from './user.service';

/**
 * A member refused by their plan (no CLASSIQUE, or advanced filters without CIBLE). Answered 403:
 * it used to be a 500, so SBC Network's refusals counted as server errors (13% of sso/search).
 */
export class ContactAccessError extends Error {
    readonly status = 403;
    constructor(message: string, readonly code: 'SUBSCRIPTION_REQUIRED' | 'CONTACT_PLAN_REQUIRED') {
        super(message);
        this.name = 'ContactAccessError';
    }
}

export class ContactService {
    private userRepository: UserRepository;
    private subscriptionService: SubscriptionService;
    private userService: UserService;

    constructor() {
        this.userRepository = new UserRepository();
        this.subscriptionService = new SubscriptionService();
        this.userService = new UserService();
    }

    /**
     * Check if a user has access to specific contact features
     * @param userId The user ID to check subscriptions for
     * @param requiredSubscription The subscription type required
     * @returns Boolean indicating if the user has the required subscription
     */
    private async hasSubscriptionAccess(userId: string, requiredSubscription: SubscriptionType): Promise<boolean> {
        // Basic platform access check - Assuming CLASSIQUE is platform access
        if (requiredSubscription === SubscriptionType.CLASSIQUE) {
            return await this.subscriptionService.hasActiveSubscription(userId);
        }

        // Advanced contact plan check - Assuming CIBLE is contact plan
        if (requiredSubscription === SubscriptionType.CIBLE) {
            return await this.subscriptionService.hasContactPlanSubscription(userId);
        }

        return false;
    }

    /**
     * Validate contact search filters based on user's subscription
     * @param userId The user ID performing the search
     * @param filters The filter parameters to validate
     * @throws Error if the user doesn't have access to certain filters
     */
    private async validateFilters(userId: string, filters: ContactSearchFilters): Promise<void> {
        const hasBasicAccess = await this.hasSubscriptionAccess(userId, SubscriptionType.CLASSIQUE);

        if (!hasBasicAccess) {
            throw new ContactAccessError('You need an active subscription to access contacts', 'SUBSCRIPTION_REQUIRED');
        }

        // Check if advanced filters are being used
        const usingAdvancedFilters =
            filters.sex !== undefined ||
            filters.minAge !== undefined ||
            filters.maxAge !== undefined ||
            (filters.preferenceCategories && filters.preferenceCategories.length > 0) ||
            (filters.professions && filters.professions.length > 0) ||
            filters.profession !== undefined ||
            (filters.interests && filters.interests.length > 0) ||
            filters.language !== undefined ||
            filters.region !== undefined ||
            filters.city !== undefined;

        if (usingAdvancedFilters) {
            const hasContactPlan = await this.hasSubscriptionAccess(userId, SubscriptionType.CIBLE);

            if (!hasContactPlan) {
                throw new ContactAccessError('Advanced filtering requires a contact plan subscription', 'CONTACT_PLAN_REQUIRED');
            }
        }
    }

    /**
     * Search for contacts based on specified filters
     * @param userId The user ID performing the search
     * @param filters The search filter parameters
     * @returns Filtered contact data and pagination info
     */
    async searchContacts(userId: string, filters: ContactSearchFilters): Promise<ContactSearchResponse> {
        await this.validateFilters(userId, filters);

        // Set default pagination
        const pagination = {
            page: filters.page || 1,
            limit: filters.limit || 10
        };

        // Use the user service method that supports professions array and better filtering
        const result = await this.userService.findUsersByCriteria(filters, pagination, true);

        // Convert the result to ContactSearchResponse format
        return {
            users: result.users.map(user => ({
                _id: user._id?.toString() || '',
                name: user.name || '',
                email: user.email || '',
                phoneNumber: user.phoneNumber,
                region: user.region,
                city: user.city,
                sex: user.sex,
                birthDate: user.birthDate,
                language: user.language,
                profession: user.profession,
                interests: user.interests,
                avatarUrl: buildAvatarUrl((user as any).avatar),
                createdAt: user.createdAt || new Date()
            })),
            totalCount: result.totalCount,
            page: result.page,
            totalPages: result.totalPages
        };
    }

    /**
     * Generate a VCF file from contacts matching the specified filters
     * @param userId The user ID requesting the export
     * @param filters The search filter parameters
     * @returns Object containing both Buffer and string content of VCF file
     */
    async exportContactsAsVCF(userId: string, filters: ContactSearchFilters): Promise<{ buffer: Buffer; content: string }> {
        await this.validateFilters(userId, filters);

        // Remove pagination for export to get all matching contacts
        const fullFilters = { ...filters, page: undefined, limit: undefined };
        const users = await this.userService.findAllUsersByCriteria(fullFilters, true);

        // Filter and transform users to ensure required fields are present
        const validUsers = users
            .filter(user => user.name && user.email)
            .map(user => ({
                name: user.name!,
                email: user.email!,
                phoneNumber: user.phoneNumber,
                extraWhatsappNumbers: user.extraWhatsappNumbers,
                featuredWhatsappNumber: user.featuredWhatsappNumber,
                region: user.region,
                shareContactInfo: user.shareContactInfo
            }));

        const buffer = generateVCFFile(validUsers);
        const content = buffer.toString('utf8');

        return { buffer, content };
    }
} 