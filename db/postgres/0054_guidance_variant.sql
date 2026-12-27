-- The guidance variant a turn was assigned to (the policy's guidanceVariants; drawGuidanceVariant), stored in the
-- statement that claims the turn's decision, on injected and not-injected turns alike, so injectionAnalysisSql can
-- compare one guidance with another. Null on turns decided before this column existed.
ALTER TABLE public.learning_live_feedback_turns ADD COLUMN guidance_variant text;
