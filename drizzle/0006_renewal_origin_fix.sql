ALTER TABLE "license_request" DROP CONSTRAINT "license_request_origin_fields";--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_origin_fields" CHECK (
    ("license_request"."origin" = 'checkout') = ("license_request"."renewal_plan_id" is null)
    and ("license_request"."origin" = 'checkout') = ("license_request"."renews_license_id" is null)
    and ("license_request"."origin" = 'checkout' or "license_request"."exclusive")
    and ("license_request"."origin" <> 'checkout' or "license_request"."status" not in ('renewal_pending','renewal_canceled','renewal_failed'))
    and ("license_request"."origin" = 'checkout' or "license_request"."status" in ('renewal_pending','renewal_canceled','renewal_failed','approved')));