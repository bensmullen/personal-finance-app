# Synthetic Buildroot-shaped rules. All actions are bounded fixture writes.
.DEFAULT_GOAL := all
.PHONY: all defconfig dependencies printvars show-info source busybox-source busybox-patch busybox-configure guest-dependencies

BUSYBOX_DIR := $(O)/build/busybox-1.37.0
ifeq ($(GF06_FIXTURE_CASE),wrong-dir)
BUSYBOX_DIR := $(O)/build/other
endif
ifeq ($(GF06_FIXTURE_CASE),dependencies)
BUSYBOX_KCONFIG_DEPENDENCIES := guest-dependencies
endif
FINAL_DEPENDENCIES := guest-dependencies

-include $(O)/.config
fixture = /usr/bin/python3 -B "$(GF06_DRIVER)" stage

defconfig:
	@$(fixture) defconfig
dependencies:
	@$(fixture) dependencies
show-info:
	@$(fixture) show-info
printvars:
	@$(foreach v,$(sort $(filter $(VARS),$(.VARIABLES))),printf '%s\n' '$(v)=$($(v))';)
source:
	@$(fixture) source
busybox-source:
	@$(fixture) busybox-source
busybox-patch:
	@$(fixture) busybox-patch

$(BUSYBOX_DIR)/.stamp_dotconfig: busybox-patch
	@$(fixture) dotconfig
$(BUSYBOX_DIR)/.stamp_kconfig_fixup_done: $(BUSYBOX_DIR)/.stamp_dotconfig busybox-patch $(BUSYBOX_KCONFIG_DEPENDENCIES)
	@$(fixture) fixup
busybox-configure: $(FINAL_DEPENDENCIES) $(BUSYBOX_DIR)/.stamp_kconfig_fixup_done
	@$(fixture) busybox-configure
guest-dependencies:
	@$(fixture) guest-dependencies
all:
	@$(fixture) all
