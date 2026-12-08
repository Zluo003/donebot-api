package service

import (
	"context"
	"fmt"
	"math"
	"slices"
	"strings"
)

// HappyWan via XingAPI bills per submitted output second by resolution tier (480p / 720p / 1080p).
func (s *OpenAIGatewayService) xingAPIResolvedPrice(ctx context.Context, key *APIKey, model, resolution string) (*ResolvedPricing, error) {
	resolved := s.resolveOpenAIChannelPricing(ctx, model, key)
	if resolved == nil || resolved.Mode != BillingModeVideo {
		return nil, ErrModelPricingUnavailable
	}
	tier := strings.ToLower(strings.TrimSpace(resolution))
	if !slices.Contains(happyWanAllowedResolutions, tier) {
		return nil, ErrModelPricingUnavailable
	}
	for _, price := range resolved.RequestTiers {
		if strings.EqualFold(strings.TrimSpace(price.TierLabel), tier) && price.PerRequestPrice != nil && validMusePrice(*price.PerRequestPrice) {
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
	return nil, fmt.Errorf("%w: XingAPI model %s has no %q per-second tariff", ErrModelPricingUnavailable, model, tier)
}

func (s *OpenAIGatewayService) calculateXingAPIVideoCost(ctx context.Context, model string, key *APIKey, result *OpenAIForwardResult, multiplier float64) (*CostBreakdown, error) {
	if result == nil || result.VideoActualDurationSeconds <= 0 || math.IsInf(result.VideoActualDurationSeconds, 0) || math.IsNaN(result.VideoActualDurationSeconds) {
		return nil, ErrDoneBotMediaReconciliation
	}
	resolved, err := s.xingAPIResolvedPrice(ctx, key, model, result.VideoResolution)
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

func (s *OpenAIGatewayService) XingAPIInflightCost(ctx context.Context, key *APIKey, model string, info GrokMediaRequestInfo) (float64, bool) {
	if key == nil || key.Group == nil || info.DurationSeconds < happyWanMinDurationSeconds || info.DurationSeconds > happyWanMaxDurationSeconds {
		return 0, false
	}
	model = s.SeedanceBillingModel(ctx, key, model)
	rate := s.doneBotMediaBaseRate(ctx, key)
	cost, err := s.calculateXingAPIVideoCost(ctx, model, key, &OpenAIForwardResult{
		VideoActualDurationSeconds: float64(info.DurationSeconds),
		VideoResolution:            info.Resolution,
	}, resolveVideoRateMultiplier(key, rate))
	if err != nil {
		return 0, false
	}
	return cost.ActualCost, true
}

func (s *OpenAIGatewayService) PrepayDoneBotXingAPI(ctx context.Context, key *APIKey, account *Account, model string, info GrokMediaRequestInfo) error {
	if DoneBotMediaReceiptID(ctx) == "" {
		return nil
	}
	if info.DurationSeconds < happyWanMinDurationSeconds || info.DurationSeconds > happyWanMaxDurationSeconds {
		return ErrDoneBotMediaInvalid
	}
	model = s.SeedanceBillingModel(ctx, key, model)
	rate := resolveVideoRateMultiplier(key, s.doneBotMediaBaseRate(ctx, key))
	cost, err := s.calculateXingAPIVideoCost(ctx, model, key, &OpenAIForwardResult{
		VideoActualDurationSeconds: 1,
		VideoResolution:            info.Resolution,
	}, rate)
	if err != nil {
		return err
	}
	tier := strings.ToLower(strings.TrimSpace(info.Resolution))
	snapshot := DoneBotMediaPriceSnapshot{
		VideoBilling:          "submitted",
		Kind:                  "video",
		MaxUnits:              float64(info.DurationSeconds),
		Tier:                  tier,
		Rates:                 map[string]DoneBotMediaUnitPrice{tier: {Actual: cost.ActualCost, Total: cost.TotalCost}},
		RateMultiplier:        rate,
		AccountRateMultiplier: account.BillingRateMultiplier(),
	}
	return s.prepayDoneBotMedia(ctx, key, account, model, snapshot)
}
