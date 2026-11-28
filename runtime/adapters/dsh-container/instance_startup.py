"""受管评测实例的排队与实际启动预算。"""

EVALUATION_STARTUP_QUEUE_SECONDS = 360
EVALUATION_STARTUP_WORK_SECONDS = 240
STARTUP_READY_MARKER = b"dsh-dev startup stage: prepare"
EVALUATION_QUEUE_FLAGS = ("--evaluation-startup", "--evaluation-cleanup")
