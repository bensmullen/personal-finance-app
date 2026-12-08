# Synthetic Buildroot-shaped rules. All actions are bounded fixture writes.
.DEFAULT_GOAL := all
.PHONY: all defconfig dependencies printvars show-info source busybox-source busybox-extract busybox-patch busybox-configure guest-dependencies
.PHONY: host-elfutils linux-configure

BUSYBOX_DIR := $(O)/build/busybox-1.37.0
ifeq ($(GF06_FIXTURE_CASE),wrong-dir)
BUSYBOX_DIR := $(O)/build/other
endif
BUSYBOX_FINAL_DOWNLOAD_DEPENDENCIES = $(DOWNLOAD_DEPENDENCIES)
BUSYBOX_FINAL_EXTRACT_DEPENDENCIES = $(EXTRACT_DEPENDENCIES)
BUSYBOX_FINAL_PATCH_DEPENDENCIES = $(PATCH_DEPENDENCIES)
ifeq ($(GF06_FIXTURE_CASE),download-dependencies)
DOWNLOAD_DEPENDENCIES = guest-dependencies
endif
ifeq ($(GF06_FIXTURE_CASE),extract-dependencies)
EXTRACT_DEPENDENCIES = guest-dependencies
endif
ifeq ($(GF06_FIXTURE_CASE),patch-dependencies)
PATCH_DEPENDENCIES = guest-dependencies
endif
ifeq ($(GF06_FIXTURE_CASE),missing-dependency-record)
undefine BUSYBOX_FINAL_EXTRACT_DEPENDENCIES
endif
ifeq ($(GF06_FIXTURE_CASE),dependencies)
BUSYBOX_KCONFIG_DEPENDENCIES = $(FINAL_DEPENDENCIES)
endif
ifeq ($(GF06_FIXTURE_CASE),config-only-explicit-empty)
BUSYBOX_KCONFIG_DEPENDENCIES :=
endif
FINAL_DEPENDENCIES := guest-dependencies

ifeq ($(GF06_FIXTURE_CASE),duplicate-dependency-record)
EXTRA_RECORD := BUSYBOX_FINAL_PATCH_DEPENDENCIES=
endif
ifeq ($(GF06_FIXTURE_CASE),malformed-dependency-record)
EXTRA_RECORD := BUSYBOX_KCONFIG_DEPENDENCIES
endif
ifeq ($(GF06_FIXTURE_CASE),unexpected-dependency-record)
EXTRA_RECORD := BUSYBOX_FINAL_DEPENDENCIES=
endif

-include $(O)/.config
fixture = /usr/bin/python3 -SB "$(GF06_DRIVER)" stage

defconfig:
	@$(fixture) defconfig
dependencies:
	@$(fixture) dependencies
show-info:
	@$(fixture) show-info
printvars:
	@$(foreach v,$(sort $(filter $(VARS),$(.VARIABLES))),printf '%s\n' '$(v)=$($(v))';)
	@$(if $(and $(filter BUSYBOX_DIR,$(VARS)),$(EXTRA_RECORD)),printf '%s\n' '$(EXTRA_RECORD)',:)
source:
	@$(fixture) source
# Keep the fixture's existing no-op checks in Make to avoid Python startup.
busybox-source: $(BUSYBOX_FINAL_DOWNLOAD_DEPENDENCIES)
	@test -f "$(BR2_DL_DIR)/busybox/busybox-1.37.0.tar.bz2" || $(fixture) busybox-source
busybox-extract: busybox-source $(BUSYBOX_FINAL_EXTRACT_DEPENDENCIES)
busybox-patch: busybox-extract $(BUSYBOX_FINAL_PATCH_DEPENDENCIES)
	@test -e "$(O)/build/busybox-1.37.0/.stamp_patched" || $(fixture) busybox-patch

$(BUSYBOX_DIR)/.stamp_dotconfig: busybox-patch
	@$(fixture) dotconfig
$(BUSYBOX_DIR)/.stamp_kconfig_fixup_done: $(BUSYBOX_DIR)/.stamp_dotconfig busybox-patch $(BUSYBOX_KCONFIG_DEPENDENCIES)
	@$(fixture) fixup
busybox-configure: $(FINAL_DEPENDENCIES) $(BUSYBOX_DIR)/.stamp_kconfig_fixup_done
	@$(fixture) busybox-configure
guest-dependencies:
	@$(fixture) guest-dependencies
host-elfutils:
	@$(fixture) host-elfutils
linux-configure:
	@$(fixture) linux-configure
all:
	@$(fixture) all
