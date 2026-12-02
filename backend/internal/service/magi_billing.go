package service

import (
	"context"
	"fmt"
	"math"
	"strings"
)

// Magi 2 tariffs are per submitted second for its sole supported 1080p resolution.
// An explicit 1080p tier takes precedence over a configured flat video tariff.
func (s *OpenAIGatewayService) magiResolvedPrice(ctx context.Context, key *APIKey, model, resolution string) (*ResolvedPricing, error) {
	resolved := s.resolveOpenAIChannelPricing(ctx, model, key)
	if resolved == nil || resolved.Mode != BillingModeVideo {
		return nil, ErrModelPricingUnavailable
	}
	tier := strings.ToLower(strings.TrimSpace(resolution))
	if tier != "1080p" {
		return nil, ErrModelPricingUnavailable
	}
	for _, price := range resolved.RequestTiers {
		if price.TierLabel == tier && price.PerRequestPrice != nil && validMusePrice(*price.PerRequestPrice) {
			cp := *resolved
			cp.RequestTiers = nil
			cp.DefaultPerRequestPrice = *price.PerRequestPrice
			return &cp, nil
		}
	}
	if resolved.channelPricing != nil && resolved.channelPricing.PerRequestPrice != nil && validMusePrice(*resolved.channelPricing.PerRequestPrice) {
		cp := *resolved
		cp.RequestTiers = nil
		cp.DefaultPerRequestPrice = *resolved.channelPricing.PerRequestPrice
		return &cp, nil
	}
	return nil, fmt.Errorf("%w: Magi model %s has no %q per-second tariff", ErrModelPricingUnavailable, model, tier)
}

func (s *OpenAIGatewayService) calculateMagiVideoCost(ctx context.Context, model string, key *APIKey, result *OpenAIForwardResult, multiplier float64) (*CostBreakdown, error) {
	if result == nil || result.VideoActualDurationSeconds <= 0 || math.IsInf(result.VideoActualDurationSeconds, 0) || math.IsNaN(result.VideoActualDurationSeconds) {
		return nil, ErrDoneBotMediaReconciliation
	}
	resolved, err := s.magiResolvedPrice(ctx, key, model, result.VideoResolution)
	if err != nil {
		return nil, err
	}
	cost, err := s.billingService.CalculateCostUnified(CostInput{
		Ctx:            ctx,
		Model:          model,
		GroupID:        key.GroupID,
		Group:          key.Group,
		UsageUnits:     result.VideoActualDurationSeconds,
		RateMultiplier: multiplier,
		Resolver:       s.resolver,
		Resolved:       resolved,
	})
	if err == nil {
		cost.BillingMode = string(BillingModeVideo)
	}
	return cost, err
}

func (s *OpenAIGatewayService) MagiInflightCost(ctx context.Context, key *APIKey, model string, info GrokMediaRequestInfo) (float64, bool) {
	if key == nil || key.Group == nil || info.DurationSeconds < magiMinDurationSeconds || info.DurationSeconds > magiMaxDurationSeconds {
		return 0, false
	}
	model = s.SeedanceBillingModel(ctx, key, model)
	rate := s.doneBotMediaBaseRate(ctx, key)
	cost, err := s.calculateMagiVideoCost(ctx, model, key, &OpenAIForwardResult{VideoActualDurationSeconds: float64(info.DurationSeconds), VideoResolution: info.Resolution}, resolveVideoRateMultiplier(key, rate))
	if err != nil {
		return 0, false
	}
	return cost.ActualCost, true
}

func (s *OpenAIGatewayService) PrepayDoneBotMagi(ctx context.Context, key *APIKey, account *Account, model string, info GrokMediaRequestInfo) error {
	if DoneBotMediaReceiptID(ctx) == "" {
		return nil
	}
	if info.DurationSeconds < magiMinDurationSeconds || info.DurationSeconds > magiMaxDurationSeconds {
		return ErrDoneBotMediaInvalid
	}
	model = s.SeedanceBillingModel(ctx, key, model)
	rate := resolveVideoRateMultiplier(key, s.doneBotMediaBaseRate(ctx, key))
	cost, err := s.calculateMagiVideoCost(ctx, model, key, &OpenAIForwardResult{VideoActualDurationSeconds: 1, VideoResolution: info.Resolution}, rate)
	if err != nil {
		return err
	}
	snapshot := DoneBotMediaPriceSnapshot{
		VideoBilling:          "submitted",
		Kind:                  "video",
		MaxUnits:              float64(info.DurationSeconds),
		Tier:                  info.Resolution,
		Rates:                 map[string]DoneBotMediaUnitPrice{info.Resolution: {Actual: cost.ActualCost, Total: cost.TotalCost}},
		RateMultiplier:        rate,
		AccountRateMultiplier: account.BillingRateMultiplier(),
	}
	return s.prepayDoneBotMedia(ctx, key, account, model, snapshot)
}
