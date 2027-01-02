CREATE TABLE "stage_packs" (
	"repository" text NOT NULL,
	"ref" text NOT NULL,
	"commit" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stage_packs_repository_ref_pk" PRIMARY KEY("repository","ref")
);
