variable "region" {
  description = "AWS region for the table and function."
  type        = string
  default     = "ca-central-1"
}

variable "name" {
  description = "Base name for the table, function, role, secret and log group."
  type        = string
  default     = "game-factory-accounts"
}

variable "game_apps" {
  description = "Store app ids per game id (the gameId in each game's www/src/accounts.config.js), plus an optional boards allowlist (exact names, or prefixes ending in ':' such as \"daily:\"). Add an entry per published game."
  type        = map(object({ ios = optional(string), android = optional(string), boards = optional(list(string)) }))
  default = {
    "one-thumb-runner-a-d68f" = {
      ios     = "com.samielimam.gimflip" # permanent App Store bundle id (the typo is real; do not change)
      android = "com.factorygames.onethumbrunnerad68f"
    }
    "rouge-like-game-ala-bed4" = { # Solar Rift
      ios     = "com.samielimam.solarrift"
      android = "com.factorygames.rougelikegamealabed4"
      boards  = ["score", "kills", "suns", "scrap"] # only these boards take scores
    }
  }
}

variable "reserved_concurrency" {
  description = "Maximum concurrent Lambda executions (cost ceiling for the public URL)."
  type        = number
  default     = 10
}

variable "allow_dev_receipts" {
  description = "Accept simulated 'dev' purchases. Only for a staging deployment, never production."
  type        = bool
  default     = false
}
