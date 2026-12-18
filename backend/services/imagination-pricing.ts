// backend/services/imagination-pricing.ts

import { createClient } from '@supabase/supabase-js';
import { addToWallet, takeFromWallet, BALANCE_MOVED_MESSAGE } from './itc-wallet.js';

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export interface PricingConfig {
  feature_key: string;
  display_name: string;
  base_cost: number;
  current_cost: number;
  is_free_trial: boolean;
  free_trial_uses: number;
  promo_end_time: string | null;
}

export interface FreeTrialStatus {
  feature_key: string;
  uses_remaining: number;
}

export interface CostCheckResult {
  canProceed: boolean;
  cost: number;
  useFreeTrial: boolean;
  freeTrialRemaining: number;
  reason?: string;
}

export class ImaginationPricingService {

  async getAllPricing(): Promise<PricingConfig[]> {
    const { data, error } = await supabase
      .from('imagination_pricing')
      .select('*')
      .order('feature_key');

    if (error) throw new Error(`Failed to fetch pricing: ${error.message}`);
    return data || [];
  }

  async getPricing(featureKey: string): Promise<PricingConfig | null> {
    const { data, error } = await supabase
      .from('imagination_pricing')
      .select('*')
      .eq('feature_key', featureKey)
      .single();

    if (error) return null;
    return data;
  }

  async getUserFreeTrials(userId: string): Promise<FreeTrialStatus[]> {
    const { data, error } = await supabase
      .from('imagination_free_trials')
      .select('feature_key, uses_remaining')
      .eq('user_id', userId);

    if (error) return [];
    return data || [];
  }

  async getFreeTrial(userId: string, featureKey: string): Promise<FreeTrialStatus | null> {
    const { data, error } = await supabase
      .from('imagination_free_trials')
      .select('feature_key, uses_remaining')
      .eq('user_id', userId)
      .eq('feature_key', featureKey)
      .single();

    if (error) return null;
    return data;
  }

  async initializeFreeTrial(userId: string, featureKey: string): Promise<FreeTrialStatus> {
    const pricing = await this.getPricing(featureKey);
    if (!pricing || !pricing.is_free_trial) {
      throw new Error('Feature does not support free trial');
    }

    const { data, error } = await supabase
      .from('imagination_free_trials')
      .upsert({
        user_id: userId,
        feature_key: featureKey,
        uses_remaining: pricing.free_trial_uses
      }, { onConflict: 'user_id,feature_key' })
      .select()
      .single();

    if (error) throw new Error(`Failed to initialize free trial: ${error.message}`);
    return { feature_key: data.feature_key, uses_remaining: data.uses_remaining };
  }

  async checkCost(userId: string, featureKey: string, itcBalance: number): Promise<CostCheckResult> {
    const pricing = await this.getPricing(featureKey);
    if (!pricing) {
      return { canProceed: false, cost: 0, useFreeTrial: false, freeTrialRemaining: 0, reason: 'Feature not found' };
    }

    // Check if promo is active (cost is 0)
    const isPromoActive = pricing.promo_end_time && new Date(pricing.promo_end_time) > new Date();
    if (isPromoActive || pricing.current_cost === 0) {
      return { canProceed: true, cost: 0, useFreeTrial: false, freeTrialRemaining: 0 };
    }

    // Check free trial
    if (pricing.is_free_trial) {
      let freeTrial = await this.getFreeTrial(userId, featureKey);

      // Initialize if doesn't exist
      if (!freeTrial) {
        freeTrial = await this.initializeFreeTrial(userId, featureKey);
      }

      if (freeTrial.uses_remaining > 0) {
        return {
          canProceed: true,
          cost: 0,
          useFreeTrial: true,
          freeTrialRemaining: freeTrial.uses_remaining - 1
        };
      }
    }

    // Check ITC balance
    if (itcBalance >= pricing.current_cost) {
      return {
        canProceed: true,
        cost: pricing.current_cost,
        useFreeTrial: false,
        freeTrialRemaining: 0
      };
    }

    return {
      canProceed: false,
      cost: pricing.current_cost,
      useFreeTrial: false,
      freeTrialRemaining: 0,
      reason: `Insufficient ITC balance. Need ${pricing.current_cost} ITC.`
    };
  }

  async consumeFreeTrial(userId: string, featureKey: string): Promise<void> {
    // Use raw SQL for atomic decrement
    await supabase.rpc('decrement_free_trial', {
      p_user_id: userId,
      p_feature_key: featureKey
    });
  }

  /**
   * Returns the charge's ledger row id, which is what a refund has to name. Null when that row could
   * not be written: the ITC is still taken.
   *
   * Pass attempts: 1 when a plain-read "already done" guard ran before this: see takeFromWallet.
   */
  async deductITC(userId: string, amount: number, reason: string, { attempts }: { attempts?: number } = {}): Promise<string | null> {
    // Get current balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single();

    if (walletError || !wallet) {
      throw new Error('Wallet not found');
    }

    if (wallet.itc_balance < amount) {
      throw new Error('Insufficient ITC balance');
    }

    // Deduct balance. A throw here means nothing was taken, so a caller must not refund it.
    const take = await takeFromWallet(supabase, userId, wallet.itc_balance, amount, { site: 'imagination-pricing', attempts });
    if (take.outcome === 'short') throw new Error('Insufficient ITC balance');
    if (take.outcome === 'moving') throw new Error(BALANCE_MOVED_MESSAGE);
    if (take.outcome === 'failed') throw new Error(`Failed to deduct ITC: ${take.reason}`);
    const newBalance = take.balanceAfter;

    // Log transaction. Live itc_transactions schema is
    // (type, amount, reference, balance_after, metadata) — there is NO
    // `reason`/`status` column, so the previous insert silently failed and
    // every Imagination Station AI spend went unlogged.
    const { data: rows, error: ledgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'debit',
      amount: -amount,
      balance_after: newBalance,
      reference: `imagination_station:${reason}`,
      metadata: { source: 'imagination_station', reason, status: 'completed' }
    }).select('id');
    if (ledgerError) console.error('[imagination-pricing] deduct ledger insert failed:', ledgerError.message);
    return rows?.[0]?.id ?? null;
  }

  /**
   * Give a charge back. True when the money landed. Refunds run inside the catch of a failed job, so
   * this answers instead of throwing: a throw there would replace the error the customer should see,
   * and flare-studio's outer catch would pay the whole price on top. A false has been logged with who
   * is owed what, and leaves no ledger row for money that never moved.
   */
  async refundITC(userId: string, amount: number, reason: string): Promise<boolean> {
    const back = await addToWallet(supabase, userId, amount, { site: 'imagination-pricing/refund' });
    if (back.outcome !== 'added') return false;

    const { error: refundLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'credit',
      amount: amount,
      balance_after: back.balanceAfter,
      reference: `imagination_station_refund:${reason}`,
      metadata: { source: 'imagination_station', reason, status: 'refund' }
    });
    if (refundLedgerError) console.error('[imagination-pricing] refund ledger insert failed:', refundLedgerError.message);
    return true;
  }

  // Admin methods
  async updatePricing(featureKey: string, updates: Partial<PricingConfig>): Promise<PricingConfig> {
    const { data, error } = await supabase
      .from('imagination_pricing')
      .update(updates)
      .eq('feature_key', featureKey)
      .select()
      .single();

    if (error) throw new Error(`Failed to update pricing: ${error.message}`);
    return data;
  }

  async setPromo(durationHours: number): Promise<void> {
    const promoEndTime = new Date(Date.now() + durationHours * 60 * 60 * 1000);

    await supabase
      .from('imagination_pricing')
      .update({
        current_cost: 0,
        promo_end_time: promoEndTime.toISOString()
      })
      .neq('feature_key', 'placeholder');
  }

  async resetToDefaults(): Promise<void> {
    const { data: pricing } = await supabase
      .from('imagination_pricing')
      .select('feature_key, base_cost');

    if (pricing) {
      for (const p of pricing) {
        await supabase
          .from('imagination_pricing')
          .update({ current_cost: p.base_cost, promo_end_time: null })
          .eq('feature_key', p.feature_key);
      }
    }
  }
}

export const pricingService = new ImaginationPricingService();
