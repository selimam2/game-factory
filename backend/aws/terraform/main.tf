# Accounts & leaderboards backend: one Lambda (Function URL) + one DynamoDB table,
# plus an S3 bucket where closed daily leaderboards are archived each day.
# See ../../README.md for the API and deploy steps.

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.6" }
  }
  # State lives in S3. Configure at init time, e.g.:
  #   terraform init -backend-config="bucket=<state-bucket>" -backend-config="key=game-factory/accounts.tfstate" \
  #     -backend-config="region=ca-central-1" -backend-config="use_lockfile=true" -backend-config="encrypt=true"
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags { tags = { project = "game-factory", component = "accounts" } }
}

# ------------------------------------------------------------------ data
resource "aws_dynamodb_table" "accounts" {
  name                        = var.name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  deletion_protection_enabled = true

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "acct"
    type = "S"
  }
  attribute {
    name = "gsk"
    type = "S"
  }
  attribute {
    name = "lb"
    type = "S"
  }
  attribute {
    name = "lbs"
    type = "N"
  }

  # Sparse index: devices and owned claims of an account. Ownerless claims drop out.
  global_secondary_index {
    name            = "byAccount"
    hash_key        = "acct"
    range_key       = "gsk"
    projection_type = "ALL"
  }

  # Leaderboards: one board per partition (<gameId>#<board>), sorted by score.
  global_secondary_index {
    name            = "leaderboard"
    hash_key        = "lb"
    range_key       = "lbs"
    projection_type = "INCLUDE"
    non_key_attributes = ["name", "acct"]
  }

  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
}

# Store credentials. Terraform only creates the secret with "{}"; set the real value out of band
# (aws secretsmanager put-secret-value), so keys never enter Terraform state or the repo.
resource "aws_secretsmanager_secret" "store" {
  name        = "${var.name}/store-credentials"
  description = "APPLE_ISSUER_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (In-App Purchase key .p8), GOOGLE_SERVICE_ACCOUNT_JSON"
}

resource "aws_secretsmanager_secret_version" "store_initial" {
  secret_id     = aws_secretsmanager_secret.store.id
  secret_string = "{}"
  lifecycle { ignore_changes = [secret_string, version_stages] }
}

# ------------------------------------------------------------------ function
data "archive_file" "lambda" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda"
  output_path = "${path.module}/.build/accounts-lambda.zip"
}

resource "aws_iam_role" "lambda" {
  name = "${var.name}-lambda"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "lambda" {
  name = "${var.name}-lambda"
  role = aws_iam_role.lambda.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"]
        Resource = [aws_dynamodb_table.accounts.arn, "${aws_dynamodb_table.accounts.arn}/index/byAccount", "${aws_dynamodb_table.accounts.arn}/index/leaderboard"]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.store.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = ["${aws_s3_bucket.archive.arn}/daily/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.lambda.arn}:*"]
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 30
}

resource "aws_lambda_function" "accounts" {
  function_name    = var.name
  role             = aws_iam_role.lambda.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256
  memory_size      = 256 # scrypt password hashing is CPU-bound; more memory = more CPU
  timeout          = 15
  # The URL is public: this caps concurrent invocations, and therefore worst-case cost.
  reserved_concurrent_executions = var.reserved_concurrency

  environment {
    variables = {
      TABLE_NAME         = aws_dynamodb_table.accounts.name
      GAME_APPS          = jsonencode(var.game_apps)
      STORE_SECRET_ARN   = aws_secretsmanager_secret.store.arn
      ALLOW_DEV_RECEIPTS = var.allow_dev_receipts ? "true" : "false"
      ARCHIVE_BUCKET     = aws_s3_bucket.archive.bucket
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda, aws_iam_role_policy.lambda]
}

# Phones authenticate with their own device tokens, so the URL itself is public.
resource "aws_lambda_function_url" "accounts" {
  function_name      = aws_lambda_function.accounts.function_name
  authorization_type = "NONE"
  cors {
    allow_origins = ["*"]
    allow_methods = ["GET", "POST", "DELETE"]
    allow_headers = ["authorization", "content-type"]
    max_age       = 3600
  }
}

resource "aws_lambda_permission" "public_url" {
  statement_id           = "AllowPublicFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.accounts.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

# Some accounts also require lambda:InvokeFunction for Function URLs (403 "requires both ... permissions").
# Scoped to calls that arrive through the Function URL, so this does not allow direct Invoke API calls.
resource "aws_lambda_permission" "public_url_invoke" {
  statement_id             = "AllowPublicFunctionUrlInvoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.accounts.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# ------------------------------------------------------------------ leaderboard archive
# Closed daily boards are copied once to s3://<bucket>/daily/<gameId>/<yyyy-mm-dd>.json (cold storage).
data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "archive" {
  bucket = "${var.name}-archive-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "archive" {
  bucket                  = aws_s3_bucket.archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_versioning" "archive" {
  bucket = aws_s3_bucket.archive.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_lifecycle_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    id     = "cold"
    status = "Enabled"
    filter { prefix = "daily/" }
    transition {
      days          = 30
      storage_class = "GLACIER_IR"
    }
  }
}

# Daily at 00:30 UTC: boards close for scores two UTC days after their date, so the run archives
# the boards that closed (and catches up on up to a week of missed runs).
resource "aws_cloudwatch_event_rule" "archive" {
  name                = "${var.name}-archive"
  description         = "Archive closed daily leaderboards to S3"
  schedule_expression = "cron(30 0 * * ? *)"
}

resource "aws_cloudwatch_event_target" "archive" {
  rule  = aws_cloudwatch_event_rule.archive.name
  arn   = aws_lambda_function.accounts.arn
  input = jsonencode({ action = "archive" })
}

resource "aws_lambda_permission" "archive_schedule" {
  statement_id  = "AllowArchiveSchedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.accounts.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.archive.arn
}
